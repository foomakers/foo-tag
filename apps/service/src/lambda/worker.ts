import type { Context, SQSEvent } from 'aws-lambda'
import {
  createLogger,
  replyThreadTs,
  type ChannelMessage,
  type Logger,
  type RawEventStore,
} from '@learnn/shared'
import { parseThreadCommand, type ProgressSink } from '@learnn/collaboration'
import { loadSkillSnapshotFromGitHub } from '@learnn/execution'
import { createSlackWebClients, receiveBlockAction } from '@learnn/slack'
import { compose, type ClientHooks, type Dispatch } from '../compose.js'
import { routeChat, type Chat } from '../chat.js'
import { createBootstrap, ssmSecrets } from './bootstrap.js'
import { DEADLINE_MARGIN_MS, TOO_LONG_TEXT, withDeadline } from './deadline.js'
import { sqsQueue, type Queue, type QueueMessage } from './queue.js'
import { RunControl, scheduleContinuation } from './continuation.js'
import {
  continueRun,
  DEFAULT_MAX_RUN_MINUTES,
  stopCheckpointed,
  type ContinueDeps,
} from './continue.js'

export interface WorkerCore {
  dispatch: Dispatch
  hooks: Pick<ClientHooks, 'processChange' | 'isActiveThread' | 'questionActions'>
  /** Stops the run serving the message's thread. */
  stop: (message: ChannelMessage) => Promise<void>
  rawEvents: RawEventStore
  chat: Chat
  logger?: Logger
  marginMs?: number
  now?: () => number
  /** Managed-agents runs that outlive an invocation: the worker checkpoints and continues them. */
  continuation?: { control: RunControl; queue: Queue }
  /** The continuation handler's dependencies; set with `continuation`. */
  resume?: Omit<ContinueDeps, 'control' | 'queue' | 'chat'>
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

/** A thread `stop` also ends a run that is parked between invocations. */
async function stopCheckpointedRun(core: WorkerCore, message: ChannelMessage): Promise<void> {
  const { continuation, resume } = core
  if (continuation && resume && parseThreadCommand(message.text) === 'stop')
    await stopCheckpointed({ control: continuation.control, resume: resume.resume }, message)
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
  await stopCheckpointedRun(core, message)
  const marginMs = core.marginMs ?? DEADLINE_MARGIN_MS
  const remainingMs = context.getRemainingTimeInMillis()
  const { continuation } = core
  // A run yields at `remaining − margin`; the backstop below only catches what never yields.
  continuation?.control.begin({
    message,
    deadlineAt: (core.now ?? Date.now)() + remainingMs - marginMs,
  })
  await withDeadline({
    remainingMs,
    marginMs: continuation ? marginMs / 2 : marginMs,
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
  const handedOver = continuation?.control.yielded
  if (continuation && handedOver)
    await scheduleContinuation(continuation.queue, message, handedOver)
}

async function runQueued(core: WorkerCore, q: QueueMessage, context: WorkerContext) {
  if (q.kind === 'message') return runMessage(core, q, context)
  if (q.kind === 'change') return core.hooks.processChange(q.change)
  if (q.kind === 'continue') {
    const { continuation, resume } = core
    if (!continuation || !resume) throw new Error('Continuation is not configured')
    return continueRun(
      { ...continuation, ...resume, chat: core.chat },
      q,
      context.getRemainingTimeInMillis(),
    )
  }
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

/** Lambda: no `git`, no tunnel — skills come from the GitHub API, long runs continue via SQS. */
async function initWorker(): Promise<ReturnType<typeof createWorker>> {
  const logger = createLogger()
  const { config, ports } = await createBootstrap({
    env: process.env,
    secrets: ssmSecrets(),
  })()
  const slack = config.slack
  const queueUrl = process.env['QUEUE_URL']
  if (!slack || !queueUrl) throw new Error('Slack config and QUEUE_URL are required')
  const chat: Chat = createSlackWebClients(slack.botToken, logger)
  const control = new RunControl({ checkpoints: ports.execution.runCheckpoints })
  const routed = routeChat({ slack: chat })
  const token = config.github.token
  const core = await compose(
    config,
    logger,
    { ...routed, progress: rememberProgress(routed.progress, control) },
    {
      storage: () => ({ ports, dataDir: '/tmp' }),
      recovery: false,
      continuation: control,
      checkout: async repo => {
        const { commit, skills, githubTracker, linearTeam, adoption } =
          await loadSkillSnapshotFromGitHub({ repo, ...(token && { token }) })
        return { commit, skills, githubTracker, linearTeam, adoption }
      },
    },
  )
  const maxRunMinutes = Number(process.env['MAX_RUN_MINUTES']) || DEFAULT_MAX_RUN_MINUTES
  return createWorker({
    ...core,
    rawEvents: ports.slack.rawEvents,
    chat,
    logger,
    continuation: { control, queue: sqsQueue(queueUrl) },
    resume: { resume: core.resume, maxRunMs: maxRunMinutes * 60_000 },
  })
}

/** The run's progress message is remembered, so a continuation updates it in place. */
const rememberProgress = (sink: ProgressSink, control: RunControl): ProgressSink => ({
  ...sink,
  open: async (target, text) => {
    control.progressTs = await sink.open(target, text)
    return control.progressTs
  },
})

/** Lambda entry: the composition is built once per container; a failed init is retried. */
export async function handler(event: SQSEvent, context: Context): Promise<void> {
  const attempt = (memo ??= initWorker())
  attempt.catch(() => {
    if (memo === attempt) memo = undefined
  })
  return (await attempt)(event, context)
}
