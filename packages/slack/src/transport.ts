import { App, LogLevel, webApi } from '@slack/bolt'
import { createLogger, type AppConfig, type Logger } from '@learnn/shared'
import type { SlackMessageEvent } from './events.js'
import type { RawEventStore } from './event-log.js'
import { type SlackPublisher, type ThreadReply, toBlocks } from './publish.js'
import { BoltProgressSink } from './publish/progress-sink.js'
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

// Slack can report partial success for internal_error and fatal_error.
// Only known rejections establish that no message was posted.
const RATE_LIMITS = new Set(['rate_limited', 'ratelimited'])
const POST_REJECTIONS = new Set([
  ...RATE_LIMITS,
  'message_limit_exceeded',
  // Slack rejected a missing or truncated POST body. A network timeout is ambiguous.
  'request_timeout',
  'invalid_form_data',
  'invalid_post_type',
  'missing_post_type',
  'invalid_arguments',
  'invalid_blocks',
  'invalid_blocks_format',
  'missing_argument',
  'no_text',
  'not_authed',
  'invalid_auth',
  'not_allowed_token_type',
  'account_inactive',
  'token_expired',
  'token_revoked',
  'two_factor_setup_required',
  'missing_scope',
  'no_permission',
  'access_denied',
  'accesslimited',
  'app_access_restricted',
  'ekm_access_denied',
  'enterprise_is_restricted',
  'org_login_required',
  'team_access_not_granted',
  'team_added_to_org',
  'team_not_found',
  'messages_tab_disabled',
  'channel_not_found',
  'cannot_reply_to_message',
  'is_archived',
  'not_in_channel',
  'posting_to_channel_denied',
  'restricted_action',
  'restricted_action_non_threadable_channel',
  'restricted_action_read_only_channel',
  'restricted_action_thread_locked',
  'restricted_action_thread_only_channel',
])

// Node fetch wraps DNS, connection and TLS failures in a TypeError. A reset or
// timeout without evidence of the failed phase may follow a successful POST.
const PRE_SEND_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT',
  // Certificate verification fails during the handshake, before any request bytes.
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function failedBeforeSend(error: Error): boolean {
  const cause = error.cause ?? error
  if (typeof cause !== 'object' || cause === null) return false
  if (cause instanceof AggregateError) {
    return (
      cause.errors.length > 0 && cause.errors.every(e => e instanceof Error && failedBeforeSend(e))
    )
  }
  return hasPreSendMarker(cause)
}

function hasPreSendMarker(cause: object): boolean {
  if ('syscall' in cause && (cause.syscall === 'getaddrinfo' || cause.syscall === 'connect')) {
    return true
  }
  return 'code' in cause && typeof cause.code === 'string' && PRE_SEND_CODES.has(cause.code)
}

/** Publishes replies through the Bolt web client, keyed to the thread. */
export class BoltSlackPublisher implements SlackPublisher {
  private refusalClient?: webApi.WebClient
  private retryAt = 0

  constructor(private readonly app: App) {}

  async addReaction(channelId: string, ts: string, name: string): Promise<void> {
    await this.app.client.reactions.add({ channel: channelId, timestamp: ts, name })
  }

  private getRefusalClient(): webApi.WebClient {
    // A later rejection cannot rule out delivery of an earlier POST whose response was lost.
    this.refusalClient ??= new webApi.WebClient(this.app.client.token, {
      slackApiUrl: this.app.client.slackApiUrl,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
    })
    return this.refusalClient
  }

  async publishInThread(reply: ThreadReply, kind: 'reply' | 'refusal' = 'reply'): Promise<void> {
    const client = kind === 'refusal' ? this.getRefusalClient() : this.app.client
    // Slack limits chat.postMessage per workspace. A concurrent 429 can extend the wait.
    while (this.retryAt > Date.now()) {
      await new Promise(resolve => setTimeout(resolve, this.retryAt - Date.now()))
    }
    try {
      await client.chat.postMessage({
        channel: reply.channelId,
        thread_ts: reply.threadTs,
        reply_broadcast: reply.broadcast ?? false,
        text: reply.text,
        ...(reply.broadcast
          ? { unfurl_links: false, unfurl_media: false }
          : { blocks: toBlocks(reply.text) }),
      })
    } catch (error) {
      this.recordRejection(error)
      throw error
    }
  }

  private recordRejection(error: unknown): void {
    if (error instanceof webApi.WebAPIRateLimitedError) {
      this.markUnsent(error, true, error.retryAfter)
    } else if (error instanceof webApi.WebAPIRequestError && failedBeforeSend(error.original)) {
      this.markUnsent(error, false)
    } else if (
      error instanceof webApi.WebAPIPlatformError &&
      error.data.ok === false &&
      POST_REJECTIONS.has(error.data.error)
    ) {
      this.markUnsent(
        error,
        RATE_LIMITS.has(error.data.error),
        error.data.response_metadata?.retryAfter,
      )
    }
  }

  private markUnsent(error: Error, rateLimited: boolean, retryAfter = rateLimited ? 1 : 0): void {
    this.retryAt = Math.max(this.retryAt, Date.now() + retryAfter * 1000)
    Object.assign(error, { posted: false, retryAt: rateLimited ? this.retryAt : undefined })
  }
}

export interface SlackTransportDeps {
  config: AppConfig
  rawEvents: RawEventStore
  logger?: Logger
  process: (event: SlackMessageEvent, acknowledge: () => Promise<void>) => Promise<void>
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
 * the event_id-keyed dedup and produced two replies. Non-mention messages need
 * no handler (AC-2), so `app.message` is intentionally not wired.
 */
export function createSlackApp(deps: SlackTransportDeps) {
  const app = new App({
    token: deps.config.slack.botToken,
    appToken: deps.config.slack.appToken,
    signingSecret: deps.config.slack.signingSecret,
    socketMode: true,
    logLevel: LogLevel.INFO,
  })
  const publisher = new BoltSlackPublisher(app)
  const logger = deps.logger ?? createLogger()
  const onEvent = async (args: BoltArgs): Promise<void> => {
    const event = normalizeEvent(args.event as RawBoltEvent, args.body as RawBoltBody)
    await receiveEvent(
      {
        rawEvents: deps.rawEvents,
        botUserId: deps.config.slack.botUserId,
        process: e => deps.process(e, () => acknowledge(publisher, e, logger)),
      },
      event,
      async () => {},
    )
  }
  app.event('app_mention', onEvent)
  return { app, publisher, progress: new BoltProgressSink(app, logger) }
}
