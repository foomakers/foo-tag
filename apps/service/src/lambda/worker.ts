import type { Context, SQSEvent } from 'aws-lambda'
import {
  createLogger,
  replyThreadTs,
  type ChannelMessage,
  type Logger,
  type RawEventStore,
} from '@learnn/shared'
import { createSlackWebClients, receiveBlockAction } from '@learnn/slack'
import { compose, type ClientHooks, type Dispatch } from '../compose.js'
import { routeChat, type Chat } from '../chat.js'
import { createBootstrap, ssmSecrets } from './bootstrap.js'
import { DEADLINE_MARGIN_MS, TOO_LONG_TEXT, withDeadline } from './deadline.js'
import type { QueueMessage } from './queue.js'
import { unavailableSkills } from './runtime.js'

export interface WorkerCore {
  dispatch: Dispatch
  hooks: Pick<ClientHooks, 'processChange' | 'isActiveThread' | 'questionActions'>
  /** Stops the run serving the message's thread. */
  stop: (message: ChannelMessage) => Promise<void>
  rawEvents: RawEventStore
  chat: Chat
  logger?: Logger
  marginMs?: number
}

type WorkerContext = Pick<Context, 'getRemainingTimeInMillis'>

/** Best effort, like the host: the 👀 reaction must never fail a run. */
async function acknowledge(core: WorkerCore, m: ChannelMessage): Promise<void> {
  try {
    await core.chat.publisher.addReaction(m.channelId, m.ts, 'eyes')
  } catch {
    core.logger?.warn({ eventId: m.eventId }, 'Slack acknowledgement reaction failed')
  }
}

async function runMessage(
  core: WorkerCore,
  m: Extract<QueueMessage, { kind: 'message' }>,
  context: WorkerContext,
): Promise<void> {
  const { message } = m
  if (m.source === 'thread_reply') {
    if (!(await core.hooks.isActiveThread(message))) return
    // The ingress did not store unrelated chat; an active thread's reply is stored here, once.
    await core.rawEvents.persist(message, message, false)
  }
  await withDeadline({
    remainingMs: context.getRemainingTimeInMillis(),
    marginMs: core.marginMs ?? DEADLINE_MARGIN_MS,
    run: () => core.dispatch(message, () => acknowledge(core, message)),
    onDeadline: async () => {
      await core.stop(message).catch(() => {})
      await core.chat.publisher.publishInThread({
        channelId: message.channelId,
        threadTs: replyThreadTs(message),
        text: TOO_LONG_TEXT,
      })
    },
  })
}

async function runQueued(core: WorkerCore, q: QueueMessage, context: WorkerContext) {
  if (q.kind === 'message') return runMessage(core, q, context)
  if (q.kind === 'change') return core.hooks.processChange(q.change)
  return receiveBlockAction(core.hooks.questionActions, q.answer, async () => {})
}

/**
 * SQS FIFO worker (batch 1): the core runs only here. A failure throws, so SQS redelivers the
 * message (three receives, then the DLQ); the core's input registration makes a redelivery safe.
 */
export function createWorker(core: WorkerCore) {
  return async (event: SQSEvent, context: WorkerContext): Promise<void> => {
    for (const record of event.Records)
      await runQueued(core, JSON.parse(record.body) as QueueMessage, context)
  }
}

let memo: Promise<ReturnType<typeof createWorker>> | undefined

async function initWorker(): Promise<ReturnType<typeof createWorker>> {
  const logger = createLogger()
  const { config, ports } = await createBootstrap({
    env: process.env,
    secrets: ssmSecrets(),
  })()
  const slack = config.slack
  if (!slack) throw new Error('Slack config is required')
  const chat: Chat = createSlackWebClients(slack.botToken, logger)
  const core = await compose(config, logger, routeChat({ slack: chat }), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: () => unavailableSkills,
    recovery: false,
  })
  return createWorker({ ...core, rawEvents: ports.slack.rawEvents, chat, logger })
}

/** Lambda entry: the composition is built once per container; a failed init is retried. */
export async function handler(event: SQSEvent, context: Context): Promise<void> {
  const attempt = (memo ??= initWorker())
  attempt.catch(() => {
    if (memo === attempt) memo = undefined
  })
  return (await attempt)(event, context)
}
