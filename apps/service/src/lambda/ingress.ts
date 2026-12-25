import { bindingReader } from '@learnn/collaboration'
import {
  createLogger,
  seedBindings,
  type AppConfig,
  type ChannelChange,
  type ConfigStore,
  type Logger,
  type RawEventStore,
  type SecretStore,
} from '@learnn/shared'
import {
  detectMention,
  isFromBotOrSelf,
  isNote,
  normalizeBlockAction,
  normalizeChange,
  normalizeEvent,
  receiveChange,
  toChannelMessage,
  verifySlackRequest,
  type RawBoltBody,
  type RawBoltEvent,
  type SlackMessageEvent,
} from '@learnn/slack'
import { currentSlack } from '../slack-access.js'
import { createBootstrap, ssmSecrets, type BootstrapDeps } from './bootstrap.js'
import { KEYS_PATH_ENV, ssmKeys } from './ssm-secrets.js'
import { conversationGroup, sqsQueue, type Queue, type QueueMessage } from './queue.js'

/** The Function URL request, reduced to what the ingress reads. */
export interface IngressRequest {
  body?: string | undefined
  isBase64Encoded?: boolean | undefined
  headers: Record<string, string | undefined>
}

export interface IngressResponse {
  statusCode: number
  body: string
  headers?: Record<string, string>
}

export interface IngressDeps {
  signingSecret: string
  botUserId: string
  rawEvents: RawEventStore
  queue: Queue
  /** Channels with a binding: anything else is acknowledged and dropped. */
  isBound: (channelId: string) => boolean | Promise<boolean>
  nowSeconds?: () => number
  logger?: Logger
}

const ok = (body = '', headers?: Record<string, string>): IngressResponse => ({
  statusCode: 200,
  body,
  ...(headers && { headers }),
})

const groupOf = conversationGroup

interface EventEnvelope {
  type?: string
  challenge?: string
  team_id?: string
  event_id?: string
  event?: RawBoltEvent & { type?: string }
}

/** Plain thread reply in a bound channel: the worker decides whether the thread is active. */
function isCandidateReply(e: SlackMessageEvent, botUserId: string): boolean {
  return (
    e.threadTs !== undefined &&
    e.threadTs !== e.ts &&
    e.text !== '' &&
    !isFromBotOrSelf(e, botUserId) &&
    !detectMention(e.text, botUserId) &&
    !isNote(e.text, botUserId)
  )
}

interface Ctx extends IngressDeps {
  logger: Logger
}

/** Persist-before-ack, then queue once. The raw event stays "pending" until its send succeeds. */
async function forward(ctx: Ctx, key: SlackMessageEvent, message: QueueMessage): Promise<void> {
  const { isNew } = await ctx.rawEvents.persist(key, key, true)
  if (!isNew && !(await ctx.rawEvents.isChangePending(key))) return
  await ctx.queue.send({
    message,
    groupId: groupOfMessage(message),
    deduplicationId: key.eventId,
  })
  await ctx.rawEvents.clearChangePending(key)
}

async function onThreadReply(ctx: Ctx, event: SlackMessageEvent): Promise<void> {
  if (!isCandidateReply(event, ctx.botUserId) || !(await ctx.isBound(event.channelId))) return
  // Not persisted here: unrelated chat is never stored; the worker persists active threads.
  const message = toChannelMessage(event, ctx.botUserId)
  await ctx.queue.send({
    message: { kind: 'message', source: 'thread_reply', message },
    groupId: groupOf(message),
    deduplicationId: event.eventId,
  })
}

async function onChange(ctx: Ctx, raw: RawBoltEvent, body: RawBoltBody): Promise<void> {
  const change = normalizeChange(raw, body)
  if (!change || change.userId === ctx.botUserId || !(await ctx.isBound(change.channelId))) return
  const send = async (c: ChannelChange) => {
    await ctx.queue.send({
      message: { kind: 'change', change: c },
      groupId: groupOf({ ...c, ts: c.messageTs }),
      deduplicationId: c.eventId,
    })
  }
  await receiveChange(
    { rawEvents: ctx.rawEvents, botUserId: ctx.botUserId, process: send },
    change,
    async () => {},
    raw,
  )
}

async function onMention(ctx: Ctx, raw: RawBoltEvent, body: RawBoltBody): Promise<void> {
  const event = normalizeEvent(raw, body)
  const message = toChannelMessage(event, ctx.botUserId)
  const actionable =
    !isFromBotOrSelf(event, ctx.botUserId) &&
    message.addressed &&
    (await ctx.isBound(event.channelId))
  if (!actionable) {
    await ctx.rawEvents.persist(event, event, false)
    return
  }
  await forward(ctx, event, { kind: 'message', source: 'app_mention', message })
}

async function onEvent(ctx: Ctx, envelope: EventEnvelope): Promise<void> {
  const raw = envelope.event
  if (!raw) return
  const body = { team_id: envelope.team_id ?? '', event_id: envelope.event_id ?? '' }
  if (raw.type === 'app_mention') return onMention(ctx, raw, body)
  if (raw.type !== 'message') return
  if (raw.subtype === undefined) return onThreadReply(ctx, normalizeEvent(raw, body))
  return onChange(ctx, raw, body)
}

async function onInteraction(ctx: Ctx, form: string): Promise<void> {
  const payload = new URLSearchParams(form).get('payload')
  const answer = payload && normalizeBlockAction(JSON.parse(payload))
  if (!answer) return
  await ctx.queue.send({
    message: { kind: 'answer', answer },
    groupId: `${answer.teamId}:${answer.channelId}:answers`,
    deduplicationId: `answer:${answer.actionKey}`,
  })
}

const header = (req: IngressRequest, name: string) =>
  Object.entries(req.headers).find(([k]) => k.toLowerCase() === name)?.[1]

async function route(ctx: Ctx, req: IngressRequest, body: string): Promise<IngressResponse> {
  if (header(req, 'content-type')?.startsWith('application/x-www-form-urlencoded')) {
    await onInteraction(ctx, body)
    return ok()
  }
  const envelope = JSON.parse(body) as EventEnvelope
  if (envelope.type === 'url_verification')
    return ok(JSON.stringify({ challenge: envelope.challenge }), {
      'content-type': 'application/json',
    })
  await onEvent(ctx, envelope)
  return ok()
}

/**
 * Slack ingress: verify, then persist before acking and queue exactly once. A send failure
 * answers 500 and Slack's retry finishes it; a completed duplicate is acknowledged, queuing nothing.
 */
export function createIngress(
  deps: IngressDeps,
): (req: IngressRequest) => Promise<IngressResponse> {
  const ctx: Ctx = { ...deps, logger: deps.logger ?? createLogger() }
  return async req => {
    const body = req.isBase64Encoded
      ? Buffer.from(req.body ?? '', 'base64').toString('utf8')
      : (req.body ?? '')
    const verdict = verifySlackRequest({
      body,
      headers: req.headers,
      signingSecret: deps.signingSecret,
      nowSeconds: (deps.nowSeconds ?? (() => Date.now() / 1000))(),
    })
    if (!verdict.ok) {
      ctx.logger.warn({ reason: verdict.reason }, 'Slack request rejected')
      return { statusCode: 401, body: verdict.reason }
    }
    try {
      return await route(ctx, req, body)
    } catch (error) {
      ctx.logger.error({ err: error }, 'Slack ingress failed')
      return { statusCode: 500, body: 'retry' }
    }
  }
}

function groupOfMessage(m: QueueMessage): string {
  return m.kind === 'message' ? groupOf(m.message) : ''
}

/**
 * The stored bindings, once the declared channels are among them: before the first worker run
 * nothing else has written them. Called for signed requests only (ADR-011).
 */
export function storedBindings(
  store: Pick<ConfigStore, 'listBindings' | 'addBinding' | 'getBinding' | 'putBinding'>,
  declared: AppConfig['channels'],
): Pick<ConfigStore, 'listBindings'> {
  return {
    listBindings: async () => {
      const stored = await store.listBindings()
      const missing = declared.filter(d => !stored.some(b => b.channelId === d.channelId))
      if (missing.length === 0) return stored
      await seedBindings(store, missing)
      return store.listBindings()
    },
  }
}

/**
 * The deployed ingress: the signing secret in force is read per request, so a connection saved in
 * the console needs no redeploy. Without one, every request is refused.
 */
export function createIngressHandler(
  bootstrapDeps: BootstrapDeps,
  host: {
    keys: Pick<SecretStore, 'get'> | undefined
    queue: Queue
    now?: () => number
    logger?: Logger
  },
): (req: IngressRequest) => Promise<IngressResponse> {
  const boot = createBootstrap({ ...bootstrapDeps, seed: false })
  const now = host.now ?? (() => Date.now())
  const logger = host.logger ?? createLogger()
  let bindings: ReturnType<typeof bindingReader> | undefined
  let connection: ReturnType<typeof currentSlack> | undefined
  return async req => {
    const { config, ports } = await boot()
    connection ??= currentSlack({
      store: ports.config,
      config,
      secrets: host.keys,
      secret: 'signingSecret',
      now,
    })
    const access = await connection()
    if (!access) return { statusCode: 503, body: 'not connected' }
    bindings ??= bindingReader(storedBindings(ports.config, config.channels), {
      onError: err => logger.warn({ event: 'bindings.unavailable', err }, 'channel gate closed'),
    })
    return createIngress({
      signingSecret: access.value,
      botUserId: access.botUserId,
      rawEvents: ports.slack.rawEvents,
      queue: host.queue,
      isBound: bindings.isKnown,
      nowSeconds: () => now() / 1000,
      logger,
    })(req)
  }
}

let memo: ((req: IngressRequest) => Promise<IngressResponse>) | undefined

/** Lambda Function URL entry: cold-start init is memoized across invocations. */
export async function handler(req: IngressRequest): Promise<IngressResponse> {
  if (!memo) {
    const queueUrl = process.env['QUEUE_URL']
    if (!queueUrl) throw new Error('QUEUE_URL is required')
    const keysPath = process.env[KEYS_PATH_ENV]
    memo = createIngressHandler(
      { env: process.env, secrets: ssmSecrets() },
      { keys: keysPath ? ssmKeys(keysPath) : undefined, queue: sqsQueue(queueUrl) },
    )
  }
  return memo(req)
}
