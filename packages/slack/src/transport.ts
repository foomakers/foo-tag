import { App, LogLevel } from '@slack/bolt'
import type { AppConfig } from '@learnn/shared'
import type { SlackMessageEvent } from './events.js'
import type { RawEventStore } from './event-log.js'
import { type SlackPublisher, type ThreadReply, toBlocks } from './publish.js'
import { receiveEvent } from './receive.js'

interface RawBoltEvent {
  channel?: string
  user?: string
  bot_id?: string
  subtype?: string
  text?: string
  ts?: string
  thread_ts?: string
  files?: unknown[]
}

interface RawBoltBody {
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

/** Publishes replies through the Bolt web client, keyed to the thread. */
export class BoltSlackPublisher implements SlackPublisher {
  constructor(private readonly app: App) {}

  async acknowledgeMention(channelId: string, ts: string): Promise<void> {
    await this.app.client.reactions.add({ channel: channelId, timestamp: ts, name: 'eyes' })
  }

  async publishInThread(reply: ThreadReply): Promise<void> {
    await this.app.client.chat.postMessage({
      channel: reply.channelId,
      thread_ts: reply.threadTs,
      text: reply.text,
      blocks: toBlocks(reply.text),
    })
  }
}

class BoltProgress {
  constructor(private readonly app: App) {}

  async open(target: Omit<ThreadReply, 'text'>, text: string): Promise<string> {
    const result = await this.app.client.chat.postMessage({
      channel: target.channelId,
      thread_ts: target.threadTs,
      text,
    })
    if (!result.ts) throw new Error('Missing Slack progress timestamp')
    return result.ts
  }

  async update(target: Omit<ThreadReply, 'text'>, ts: string, text: string): Promise<void> {
    await this.app.client.chat.update({ channel: target.channelId, ts, text })
  }
}

export interface SlackTransportDeps {
  config: AppConfig
  rawEvents: RawEventStore
  process: (event: SlackMessageEvent) => Promise<void>
}

/**
 * Wire a Socket Mode Bolt app. The envelope ack is managed by Bolt; the
 * persist-before-ack and dedup invariants are enforced in {@link receiveEvent}.
 *
 * Mentions are subscribed from a SINGLE source — `app_mention` — so that one
 * logical human mention yields exactly one in-thread reply (finding r0-1). Slack
 * delivers a mention as two distinct envelopes (an `app_mention` and a
 * `message`, each with its own `event_id`); subscribing to both let both escape
 * the event_id-keyed dedup and produced two replies. Non-mention messages need
 * no handler (AC-2), so `app.message` is intentionally not wired.
 */
export function createSlackApp(deps: SlackTransportDeps): {
  app: App
  publisher: SlackPublisher
  progress: BoltProgress
} {
  const app = new App({
    token: deps.config.slack.botToken,
    appToken: deps.config.slack.appToken,
    signingSecret: deps.config.slack.signingSecret,
    socketMode: true,
    logLevel: LogLevel.INFO,
  })
  const onEvent = async (args: BoltArgs): Promise<void> => {
    const event = normalizeEvent(args.event as RawBoltEvent, args.body as RawBoltBody)
    await receiveEvent(
      { rawEvents: deps.rawEvents, botUserId: deps.config.slack.botUserId, process: deps.process },
      event,
      async () => {},
    )
  }
  app.event('app_mention', onEvent)
  return { app, publisher: new BoltSlackPublisher(app), progress: new BoltProgress(app) }
}
