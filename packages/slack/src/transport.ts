import { App, LogLevel, webApi } from '@slack/bolt'
import {
  createLogger,
  plainText,
  type AppConfig,
  type ChannelChange,
  type ChannelMessage,
  type ConversationPublisher,
  type Logger,
  type MessageRoute,
  type QuestionPost,
  type QuestionPublisher,
  type ThreadReply,
} from '@learnn/shared'
import { toChannelMessage, type SlackMessageChange, type SlackMessageEvent } from './events.js'
import { detectMention, isFromBotOrSelf, isNote } from './mention.js'
import { toBlocks, toMrkdwn } from './publish.js'
import { BoltProgressSink } from './publish/progress-sink.js'
import { receiveChange, receiveEvent, type ReceiveDeps } from './receive.js'
import { normalizeBlockAction, receiveBlockAction, type ReceiveActionDeps } from './interactions.js'
import { questionBlocks, resolvedBlocks } from './publish/question-blocks.js'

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
export function normalizeEvent(raw: RawBoltEvent, body: RawBoltBody): SlackMessageEvent {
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
export class BoltSlackPublisher implements ConversationPublisher, QuestionPublisher {
  private refusalClient?: webApi.WebClient
  private retryAt = 0

  constructor(private readonly app: Pick<App, 'client'>) {}

  async addReaction(channelId: string, ts: string, name: string): Promise<void> {
    await this.app.client.reactions.add({ channel: channelId, timestamp: ts, name })
  }

  async postQuestion(post: QuestionPost): Promise<string> {
    const res = await this.app.client.chat.postMessage({
      channel: post.channelId,
      thread_ts: post.threadTs,
      text: toMrkdwn(post.prompt),
      blocks: questionBlocks(post.questionId, toMrkdwn(post.prompt), post.options.map(plainText)),
    })
    return res.ts ?? ''
  }

  async resolveQuestion(
    channelId: string,
    messageTs: string,
    prompt: string,
    chosen: string,
  ): Promise<void> {
    await this.app.client.chat.update({
      channel: channelId,
      ts: messageTs,
      text: toMrkdwn(`${prompt} Answered: ${chosen}`),
      blocks: resolvedBlocks(toMrkdwn(prompt), toMrkdwn(chosen)),
    })
  }

  async postEphemeral(
    channelId: string,
    userId: string,
    threadTs: string,
    text: string,
  ): Promise<void> {
    await this.app.client.chat.postEphemeral({
      channel: channelId,
      user: userId,
      thread_ts: threadTs,
      text: toMrkdwn(text),
    })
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
    const text = toMrkdwn(reply.text)
    try {
      await client.chat.postMessage({
        channel: reply.channelId,
        thread_ts: reply.threadTs,
        reply_broadcast: reply.broadcast ?? false,
        text,
        ...(reply.broadcast
          ? { unfurl_links: false, unfurl_media: false }
          : { blocks: toBlocks(text) }),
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

export interface SlackTransportDeps extends Pick<ReceiveDeps, 'rawEvents' | 'processDuplicate'> {
  config: AppConfig & { slack: NonNullable<AppConfig['slack']> }
  logger?: Logger
  process: (
    message: ChannelMessage,
    acknowledge: () => Promise<void>,
    route?: Exclude<MessageRoute, { kind: 'ignore' }>,
  ) => Promise<void>
  /** Classify plain thread replies before persistence and visible feedback. */
  routeSlackMessage?: (message: ChannelMessage) => Promise<MessageRoute>
  /** Eligibility check for callers that do not provide routing. */
  isActiveThread?: (message: ChannelMessage) => boolean | Promise<boolean>
  /** Edits/deletions of earlier messages; absent ⇒ they are not subscribed. */
  processChange?: (change: ChannelChange) => Promise<void>
  /** Question-button clicks; absent ⇒ interactivity is not subscribed. */
  questionActions?: ReceiveActionDeps<unknown>
}

function isThreadReply(deps: SlackTransportDeps, event: SlackMessageEvent): boolean {
  const { botUserId } = deps.config.slack
  return (
    deps.config.channels.some(binding => binding.channelId === event.channelId) &&
    !!event.threadTs &&
    event.threadTs !== event.ts &&
    !!event.userId &&
    !!event.text.trim() &&
    !isFromBotOrSelf(event, botUserId) &&
    !detectMention(event.text, botUserId) &&
    !isNote(event.text, botUserId)
  )
}

/** Give the reaction the first visible slot, bounded by its 3 s feedback budget. */
async function acknowledge(
  publisher: ConversationPublisher,
  event: ChannelMessage,
  logger: Logger,
) {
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

type Incoming = Omit<ReceiveDeps, 'process'> & {
  process: (
    message: ChannelMessage,
    route?: Exclude<MessageRoute, { kind: 'ignore' }>,
  ) => Promise<void>
}

async function receiveThreadReply(
  deps: SlackTransportDeps,
  incoming: Incoming,
  event: SlackMessageEvent,
): Promise<void> {
  if (!isThreadReply(deps, event)) return
  const message = toChannelMessage(event, incoming.botUserId)
  const route = await deps.routeSlackMessage?.(message)
  if (route?.kind === 'ignore') return
  if (!route && !(await deps.isActiveThread?.(message))) return
  await receiveEvent(
    { ...incoming, process: m => incoming.process(m, route) },
    event,
    async () => {},
    'thread_reply',
  )
}

/** Plain thread replies and edits/deletions arrive through the `message` listener. */
function onMessage(app: App, deps: SlackTransportDeps, incoming: Incoming): void {
  const { rawEvents, processChange } = deps
  app.event('message', async (args: BoltArgs): Promise<void> => {
    const raw = args.event as RawBoltEvent
    const body = args.body as RawBoltBody
    if (raw.subtype === undefined)
      return receiveThreadReply(deps, incoming, normalizeEvent(raw, body))
    if (!processChange) return
    const change = normalizeChange(raw, body)
    if (change === null || change.userId === incoming.botUserId) return
    await receiveChange(
      { rawEvents, botUserId: incoming.botUserId, process: processChange },
      change,
      async () => {},
      raw,
    )
  })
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
  const { rawEvents, processChange, isActiveThread, routeSlackMessage } = deps
  const publisher = new BoltSlackPublisher(app)
  const logger = deps.logger ?? createLogger()
  const incoming: Incoming = {
    rawEvents,
    botUserId: deps.config.slack.botUserId,
    process: (m, route) => deps.process(m, () => acknowledge(publisher, m, logger), route),
    processDuplicate: deps.processDuplicate,
  }
  app.event('app_mention', async (args: BoltArgs): Promise<void> => {
    const event = normalizeEvent(args.event as RawBoltEvent, args.body as RawBoltBody)
    await receiveEvent(incoming, event, async () => {})
  })
  if (processChange || isActiveThread || routeSlackMessage) onMessage(app, deps, incoming)
  if (deps.questionActions) {
    const actions = deps.questionActions
    app.action(/^question:/, async ({ ack, body }) => {
      const action = normalizeBlockAction(body)
      if (action === null) return ack()
      await receiveBlockAction(actions, action, async () => ack())
    })
  }
  return { app, publisher, progress: new BoltProgressSink(app, logger) }
}

/** Outgoing Slack surface without a Bolt app: Web API calls only (no Socket Mode, no listeners). */
export function createSlackWebClients(botToken: string, logger?: Logger) {
  const app = { client: new webApi.WebClient(botToken) }
  return { publisher: new BoltSlackPublisher(app), progress: new BoltProgressSink(app, logger) }
}
