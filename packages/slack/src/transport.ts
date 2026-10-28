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
  text?: string
  ts?: string
  thread_ts?: string
}

interface RawBoltBody {
  team_id?: string
  event_id?: string
}

interface BoltArgs {
  event: unknown
  body: unknown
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
  if (raw.thread_ts !== undefined) base.threadTs = raw.thread_ts
  return base
}

/** Publishes replies through the Bolt web client, keyed to the thread. */
export class BoltSlackPublisher implements SlackPublisher {
  constructor(private readonly app: App) {}

  async publishInThread(reply: ThreadReply): Promise<void> {
    await this.app.client.chat.postMessage({
      channel: reply.channelId,
      thread_ts: reply.threadTs,
      text: reply.text,
      blocks: toBlocks(reply.text),
    })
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
 */
export function createSlackApp(deps: SlackTransportDeps): { app: App; publisher: SlackPublisher } {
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
  app.message(onEvent)
  return { app, publisher: new BoltSlackPublisher(app) }
}
