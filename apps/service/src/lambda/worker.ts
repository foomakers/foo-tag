import type { Context, SQSEvent } from 'aws-lambda'
import {
  createLogger,
  loadSandboxConfig,
  replyThreadTs,
  type ChannelMessage,
  type Logger,
  type RawEventStore,
} from '@learnn/shared'
import { createSlackWebClients, receiveBlockAction } from '@learnn/slack'
import {
  isCommandAuthorized,
  parseThreadCommand,
  presentStopConfirmed,
} from '@learnn/collaboration'
import { resolveProviderName } from '@learnn/execution'
import { compose, type ClientHooks, type Dispatch } from '../compose.js'
import { routeChat, type Chat } from '../chat.js'
import { createBootstrap, ssmSecrets } from './bootstrap.js'
import { DEADLINE_MARGIN_MS, TOO_LONG_TEXT, withDeadline } from './deadline.js'
import type { QueueMessage } from './queue.js'
import { unavailableSkills } from './runtime.js'
import { dynamoDrainMarkerFromEnv } from '../runner/drain.js'
import { ec2Starter, handoffExecutor } from '../runner/handoff.js'
import { sqsRunQueue } from '../runner/queue.js'
import { handoffRuntime } from '../runner/runtime.js'
import { dynamoStopStoreFromEnv, type StopStore } from '../runner/stop.js'

export interface WorkerCore {
  dispatch: Dispatch
  hooks: Pick<ClientHooks, 'processChange' | 'isActiveThread' | 'questionActions'>
  /** Stops the run serving the message's thread. */
  stop: (message: ChannelMessage) => Promise<void>
  rawEvents: RawEventStore
  chat: Chat
  logger?: Logger
  marginMs?: number
  /** docker-pi runs live on the runner: a thread `stop` is recorded for it to poll. */
  runner?: { stops: StopStore; isDockerPi: (channelId: string) => boolean; allowlist: string[] }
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
  const { runner } = core
  if (
    runner?.isDockerPi(message.channelId) &&
    parseThreadCommand(message.text) === 'stop' &&
    isCommandAuthorized(message.userId, runner.allowlist)
  ) {
    const threadTs = replyThreadTs(message)
    await runner.stops.request({ channelId: message.channelId, threadTs })
    await core.chat.publisher.publishInThread({
      channelId: message.channelId,
      threadTs,
      text: presentStopConfirmed(),
    })
    return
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
  const sandbox = loadSandboxConfig()
  const isDockerPi = (channelId: string) => resolveProviderName(sandbox, channelId) === 'docker-pi'
  const queueUrl = process.env['RUNNER_QUEUE_URL']
  const instanceId = process.env['RUNNER_INSTANCE_ID']
  const handoff =
    queueUrl && instanceId
      ? handoffExecutor({
          queue: sqsRunQueue(queueUrl),
          starter: ec2Starter(
            instanceId,
            undefined,
            undefined,
            dynamoDrainMarkerFromEnv(process.env),
          ),
        })
      : undefined
  const core = await compose(config, logger, routeChat({ slack: chat }), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: handoff ? handoffRuntime(isDockerPi, handoff) : () => unavailableSkills,
    recovery: false,
  })
  const runner = handoff
    ? {
        stops: dynamoStopStoreFromEnv(process.env),
        isDockerPi,
        allowlist: config.commandAllowlist,
      }
    : undefined
  return createWorker({
    ...core,
    rawEvents: ports.slack.rawEvents,
    chat,
    logger,
    ...(runner && { runner }),
  })
}

/** Lambda entry: the composition is built once per container; a failed init is retried. */
export async function handler(event: SQSEvent, context: Context): Promise<void> {
  const attempt = (memo ??= initWorker())
  attempt.catch(() => {
    if (memo === attempt) memo = undefined
  })
  return (await attempt)(event, context)
}
