import { App, LogLevel } from '@slack/bolt'
import { createLogger, type AppConfig, type Logger } from '@learnn/shared'
import type { SlackMessageChange, SlackMessageEvent } from './events.js'
import type { ChangeEventStore } from './event-log.js'
import { detectMention, isFromBotOrSelf, isNote } from './mention.js'
import { type SlackPublisher, type ThreadReply, toBlocks } from './publish.js'
import { BoltProgressSink } from './publish/progress-sink.js'
import { receiveChange, receiveEvent } from './receive.js'

export interface RawBoltEvent {
  channel?: string
  user?: string
  bot_id?: string
  subtype?: string
  text?: string
  ts?: string
  event_ts?: string
  edited?: { ts?: string }
  thread_ts?: string
  files?: unknown[]
  message?: RawBoltEvent
  previous_message?: RawBoltEvent
  deleted_ts?: string
}

export interface RawBoltBody {
  team_id?: string
  event_id?: string
}

interface BoltArgs {
  event: unknown
  body: unknown
}

/** Flag attachment presence only; files are never read. */
function withAttachments(base: SlackMessageEvent, raw: RawBoltEvent): SlackMessageEvent {
  return (raw.files?.length ?? 0) > 0 ? { ...base, hasAttachments: true } : base
}

/** Build the normalized event from the Bolt payload, honouring optional fields. */
function normalizeEvent(raw: RawBoltEvent, body: RawBoltBody): SlackMessageEvent {
  const base: SlackMessageEvent = {
    teamId: body.team_id ?? '',
    channelId: raw.channel ?? '',
    eventId: body.event_id ?? '',
    userId: raw.user ?? '',
    text: raw.text ?? '',
    ts: raw.ts ?? '',
  }
  if (raw.bot_id !== undefined) base.botId = raw.bot_id
  if (raw.subtype !== undefined) base.subtype = raw.subtype
  if (raw.thread_ts !== undefined) base.threadTs = raw.thread_ts
  return withAttachments(base, raw)
}

const defined = (o: object): SlackMessageChange =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as SlackMessageChange

function editRevision(raw: RawBoltEvent): string | undefined {
  return raw.message?.edited?.ts ?? raw.event_ts ?? raw.ts
}

/** Edit: the NEW message is `message`, the prior text rides in `previous_message`. */
function editedChange(common: Common, raw: RawBoltEvent): SlackMessageChange | null {
  const m = raw.message
  if (!m?.ts || !m.user || m.bot_id !== undefined || m.subtype === 'bot_message') return null
  // Unfurl / attachment updates re-send the message with unchanged text: not an edit.
  if (raw.previous_message?.text === m.text) return null
  return defined({
    ...common,
    kind: 'edited' as const,
    userId: m.user,
    messageTs: m.ts,
    editedTs: editRevision(raw),
    threadTs: m.thread_ts,
    text: m.text ?? '',
    previousText: raw.previous_message?.text,
  })
}

/**
 * Delete: the target ts is `deleted_ts`; the author and text ride in `previous_message`.
 * A deleted parent with replies arrives as `message_changed` with a `tombstone` message.
 */
function deletedChange(common: Common, raw: RawBoltEvent): SlackMessageChange | null {
  const p = raw.previous_message
  const ts = raw.deleted_ts ?? raw.message?.ts
  if (ts === undefined || p?.bot_id !== undefined) return null
  return defined({
    ...common,
    kind: 'deleted' as const,
    userId: p?.user ?? '',
    messageTs: ts,
    threadTs: p?.thread_ts,
    previousText: p?.text,
  })
}

type Common = Pick<SlackMessageChange, 'teamId' | 'channelId' | 'eventId'>

/** Normalize `message_changed` / `message_deleted`; null for any other message (or a bot's). */
export function normalizeChange(raw: RawBoltEvent, body: RawBoltBody): SlackMessageChange | null {
  const common = {
    teamId: body.team_id ?? '',
    channelId: raw.channel ?? '',
    eventId: body.event_id ?? '',
  }
  if (raw.subtype === 'message_changed' && raw.message?.subtype === 'tombstone')
    return deletedChange(common, raw)
  if (raw.subtype === 'message_changed') return editedChange(common, raw)
  if (raw.subtype === 'message_deleted') return deletedChange(common, raw)
  return null
}

/** Publishes replies through the Bolt web client, keyed to the thread. */
export class BoltSlackPublisher implements SlackPublisher {
  constructor(private readonly app: App) {}

  async addReaction(channelId: string, ts: string, name: string): Promise<void> {
    await this.app.client.reactions.add({ channel: channelId, timestamp: ts, name })
  }

  async publishInThread(reply: ThreadReply): Promise<void> {
    await this.app.client.chat.postMessage({
      channel: reply.channelId,
      thread_ts: reply.threadTs,
      reply_broadcast: reply.broadcast ?? false,
      text: reply.text,
      ...(reply.broadcast
        ? { unfurl_links: false, unfurl_media: false }
        : { blocks: toBlocks(reply.text) }),
    })
  }
}

export interface SlackTransportDeps {
  config: AppConfig
  rawEvents: ChangeEventStore
  logger?: Logger
  process: (event: SlackMessageEvent, acknowledge: () => Promise<void>) => Promise<void>
  /** Accept plain replies only while this conversation has an active run. */
  isActiveThread?: (event: SlackMessageEvent) => boolean
  /** Edits/deletions of earlier messages; absent ⇒ they are not subscribed. */
  processChange?: (change: SlackMessageChange) => Promise<void>
}

function isThreadReply(deps: SlackTransportDeps, event: SlackMessageEvent): boolean {
  const { botUserId } = deps.config.slack
  return (
    event.channelId === deps.config.channel.channelId &&
    !!event.threadTs &&
    event.threadTs !== event.ts &&
    !!event.userId &&
    !!event.text.trim() &&
    !isFromBotOrSelf(event, botUserId) &&
    !detectMention(event.text, botUserId) &&
    !isNote(event.text, botUserId) &&
    deps.isActiveThread?.(event) === true
  )
}

/** Give the reaction the first visible slot, bounded by its 3 s feedback budget. */
async function acknowledge(publisher: SlackPublisher, event: SlackMessageEvent, logger: Logger) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      publisher.addReaction(event.channelId, event.ts, 'eyes'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('reaction timed out')), 3000)
      }),
    ])
  } catch {
    logger.warn({ eventId: event.eventId }, 'Slack acknowledgement reaction failed or timed out')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Wire a Socket Mode Bolt app. The envelope ack is managed by Bolt; the
 * persist-before-ack and dedup invariants are enforced in {@link receiveEvent}.
 *
 * Mentions are subscribed from a SINGLE source — `app_mention` — so that one
 * logical human mention yields exactly one in-thread reply (finding r0-1). Slack
 * delivers a mention as two distinct envelopes (an `app_mention` and a
 * `message`, each with its own `event_id`); subscribing to both let both escape
 * the event_id-keyed dedup and produced two replies. Only changes and plain
 * replies in active threads are handled by the `message` listener.
 */
export function createSlackApp(deps: SlackTransportDeps) {
  const app = new App({
    token: deps.config.slack.botToken,
    appToken: deps.config.slack.appToken,
    signingSecret: deps.config.slack.signingSecret,
    socketMode: true,
    logLevel: LogLevel.INFO,
  })
  const { rawEvents, processChange, isActiveThread } = deps
  const publisher = new BoltSlackPublisher(app)
  const logger = deps.logger ?? createLogger()
  const incoming = {
    rawEvents,
    botUserId: deps.config.slack.botUserId,
    process: (e: SlackMessageEvent) => deps.process(e, () => acknowledge(publisher, e, logger)),
  }
  app.event('app_mention', async (args: BoltArgs): Promise<void> => {
    const event = normalizeEvent(args.event as RawBoltEvent, args.body as RawBoltBody)
    await receiveEvent(incoming, event, async () => {})
  })
  if (processChange || isActiveThread) {
    app.event('message', async (args: BoltArgs): Promise<void> => {
      const raw = args.event as RawBoltEvent
      const body = args.body as RawBoltBody
      if (raw.subtype === undefined) {
        const event = normalizeEvent(raw, body)
        if (isThreadReply(deps, event)) {
          await receiveEvent(incoming, event, async () => {}, 'thread_reply')
        }
        return
      }
      if (!processChange) return
      const change = normalizeChange(raw, body)
      if (change === null || change.userId === incoming.botUserId) return
      await receiveChange({ rawEvents, process: processChange }, change, async () => {}, raw)
    })
  }
  return { app, publisher, progress: new BoltProgressSink(app, logger) }
}
