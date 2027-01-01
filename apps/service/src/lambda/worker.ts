import type { Context, SQSEvent } from 'aws-lambda'
import { createHash } from 'node:crypto'
import { runOnce } from '@learnn/integrity'
import {
  cachedSecrets,
  createLogger,
  type AgentStore,
  type AppConfig,
  type StoragePorts,
  replyThreadTs,
  type ThreadKey,
  type ChannelMessage,
  type Logger,
  type MessageRoute,
  type RawEventStore,
} from '@learnn/shared'
import { dispatchAgentBuild, loadSkillSnapshotFromGitHub } from '@learnn/execution'
import { createSlackWebClients, receiveBlockAction } from '@learnn/slack'
import {
  linkQuestion,
  parseThreadCommand,
  presentIdleSandboxStopped,
  presentStopConfirmed,
  type applyTune,
  type ProgressSink,
  type TuneSave,
} from '@learnn/collaboration'
import {
  currentState,
  endSandbox,
  jobKey,
  stopIdleSandbox,
  type ThreadSandboxes,
} from '@learnn/session'
import { compose, type ClientHooks, type Dispatch } from '../compose.js'
import { readTokenFor } from '../github-access.js'
import { consoleGitHub } from '../github-source.js'
import { pluginSyncer } from '../plugin-sync.js'
import { routeChat, telegramChat, type Chat } from '../chat.js'
import { currentSlack, withSlack, type SlackAccess } from '../slack-access.js'
import type { PersonalControl } from '../personal-chat.js'
import { createBootstrap, ssmSecrets, type Bootstrapped } from './bootstrap.js'
import { KEYS_PATH_ENV, ssmKeys } from './ssm-secrets.js'
import { DEADLINE_MARGIN_MS, TOO_LONG_TEXT, withDeadline } from './deadline.js'
import { conversationGroup, sqsQueue, type Queue, type QueueMessage } from './queue.js'
import { RunControl, scheduleContinuation } from './continuation.js'
import {
  continueRun,
  DEFAULT_MAX_RUN_MINUTES,
  stopCheckpointed,
  type ContinueDeps,
} from './continue.js'
import { dynamoDrainMarkerFromEnv } from '../runner/drain.js'
import {
  handoffBuild,
  handoffConversation,
  handoffExecutor,
  handoffPersonal,
} from '../runner/handoff.js'
import {
  personalChannelPolicy,
  personalChannelsSetting,
} from '../runner/personal-channel-policy.js'
import { personalRevocationsFromEnv } from '../runner/personal-revocations.js'
import type { PersonalProvider } from '../runner/personal-request.js'
import type { BuildRequest } from '../runner/request.js'
import { ec2Starter, sqsRunQueue } from './runner-aws.js'
import { dynamoStopStoreFromEnv, type StopStore } from '../runner/stop.js'

export interface WorkerCore {
  dispatch: Dispatch
  hooks: Pick<
    ClientHooks,
    'processChange' | 'isActiveThread' | 'questionActions' | 'routeSlackMessage'
  >
  /** Stops the run serving the message's thread. */
  stop: (message: ChannelMessage) => Promise<void>
  /** Checks the current binding and the same permissions as in-process job controls. */
  canStop?: (message: ChannelMessage) => Promise<boolean>
  /** Applies a Tune save and notes it in its thread. */
  tune: (save: TuneSave) => ReturnType<typeof applyTune>
  /** Registers the plugin skills of a marketplace with Managed Agents. */
  syncPlugins?: (repo: string) => Promise<void>
  rawEvents: RawEventStore
  chat: Chat
  logger?: Logger
  marginMs?: number
  now?: () => number
  /** Managed-agents runs that outlive an invocation: the worker checkpoints and continues them. */
  continuation?: { control: RunControl; queue: Queue }
  /** The continuation handler's dependencies; set with `continuation`. */
  resume?: Omit<ContinueDeps, 'control' | 'queue' | 'chat'>
  /** Where the sandbox of each thread is recorded. */
  sandboxes?: ThreadSandboxes
  /** docker-pi runs live on the runner: a thread `stop` is recorded for it to poll. */
  runner?: {
    stops: StopStore
    isDockerPi: (thread: ThreadKey) => boolean | Promise<boolean>
  }
  personal?: {
    channelEnabled: PersonalControl['channelEnabled']
    stop: (message: ChannelMessage, thread: ThreadKey) => Promise<void>
  }
  agentBuild?: { store: AgentStore; dispatch: ReturnType<typeof handoffBuild> }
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

/** Apply an authorized stop to a runner or a run parked between invocations. */
async function stopExternalRun(core: WorkerCore, message: ChannelMessage): Promise<boolean> {
  if (parseThreadCommand(message.text) !== 'stop' || !(await core.canStop?.(message))) return false
  const { personal, chat } = core
  const { teamId, channelId } = message
  const threadTs = replyThreadTs(message)
  const thread = { teamId, channelId, threadTs }
  if (personal && (await personal.channelEnabled(teamId, channelId))) {
    await personal.stop(message, thread)
    await stopOrdinarySandbox(core, message, thread)
    await chat.publisher.publishInThread({
      channelId,
      threadTs,
      text: 'Stop requested. Sandbox cleanup has not yet been confirmed.',
    })
    return true
  }
  const runnerStop = await recordRunnerStop(core, thread)
  if (!runnerStop) {
    await stopWorkerCheckpoint(core, message)
    return false
  }
  await chat.publisher.publishInThread({
    channelId,
    threadTs,
    text: runnerStop.idle ? presentIdleSandboxStopped() : presentStopConfirmed(),
  })
  return true
}

async function stopOrdinarySandbox(core: WorkerCore, message: ChannelMessage, thread: ThreadKey) {
  const { sandboxes } = core
  await stopWorkerCheckpoint(core, message)
  await recordRunnerStop(core, thread)
  if (sandboxes && (await sandboxes.store.get(jobKey(thread)))?.agent === 'managed-agents')
    await stopIdleSandbox({ sandboxes, stop: async () => {} }, thread)
}

async function stopWorkerCheckpoint(
  { continuation, resume, sandboxes, chat }: WorkerCore,
  message: ChannelMessage,
) {
  if (continuation && resume)
    await stopCheckpointed(
      { control: continuation.control, resume: resume.resume, sandboxes, chat },
      message,
    )
}

/** A docker-pi `stop` is only recorded: the run lives on the runner, which polls for it. */
async function recordRunnerStop({ runner, sandboxes }: WorkerCore, thread: ThreadKey) {
  if (!runner || !(await runner.isDockerPi(thread))) return
  await runner.stops.request(thread)
  const key = jobKey(thread)
  const idle = sandboxes && (await currentState(sandboxes, key)) === 'idle'
  // The thread's next request may reach the runner first.
  if (sandboxes) await endSandbox(sandboxes.store, key)
  return { idle }
}

async function workerMessageRoute(
  core: WorkerCore,
  message: ChannelMessage,
): Promise<MessageRoute> {
  const route = await core.hooks?.routeSlackMessage?.(message)
  if (route) return route
  const accepted = message.addressed !== false || (await core.hooks.isActiveThread(message))
  return accepted ? { kind: 'normal', authorized: true } : { kind: 'ignore' }
}

async function runMessage(
  core: WorkerCore,
  m: Extract<QueueMessage, { kind: 'message' }>,
  context: WorkerContext,
): Promise<void> {
  const threadReply = m.source === 'thread_reply'
  const message = threadReply ? { ...m.message, addressed: false } : m.message
  const route = await workerMessageRoute(core, message)
  if (route.kind === 'ignore') return
  if (threadReply) {
    // The ingress leaves thread-reply storage to the worker after routing.
    await core.rawEvents.persist(message, message, false)
  }
  if (route.kind === 'passive') return runPassiveMessage(core, message, context)
  return runNormalMessage(core, message, context, route)
}

async function runPassiveMessage(
  core: WorkerCore,
  message: ChannelMessage,
  context: WorkerContext,
) {
  const remainingMs = context.getRemainingTimeInMillis()
  const marginMs = core.marginMs ?? DEADLINE_MARGIN_MS
  if (remainingMs <= marginMs) return
  const controller = new AbortController()
  await withDeadline({
    remainingMs,
    marginMs,
    run: () =>
      core.dispatch(message, async () => {}, { kind: 'passive', signal: controller.signal }),
    onDeadline: async () => controller.abort(),
  })
}

async function runNormalMessage(
  core: WorkerCore,
  message: ChannelMessage,
  context: WorkerContext,
  route: Extract<MessageRoute, { kind: 'normal' }>,
) {
  if (route.authorized && (await stopExternalRun(core, message))) return
  const remainingMs = context.getRemainingTimeInMillis()
  const marginMs = core.marginMs ?? DEADLINE_MARGIN_MS
  const { continuation } = core
  // A run yields at `remaining − margin`; the backstop below only catches what never yields.
  continuation?.control.begin({
    message,
    deadlineAt: (core.now ?? Date.now)() + remainingMs - marginMs,
  })
  await withDeadline({
    remainingMs,
    marginMs: continuation ? marginMs / 2 : marginMs,
    run: () => core.dispatch(message, () => acknowledge(core, message), route),
    onDeadline: async () => {
      await core.stop(message).catch(() => {})
      await core.chat.publisher.publishInThread({
        channelId: message.channelId,
        threadTs: replyThreadTs(message),
        text: TOO_LONG_TEXT,
      })
    },
  })
  await scheduleIfYielded(continuation, message)
}

async function scheduleIfYielded(c: WorkerCore['continuation'], message: ChannelMessage) {
  const handedOver = c?.control.yielded
  if (c && handedOver) await scheduleContinuation(c.queue, message, handedOver)
  else await c?.control.finish()
}

function queueBuild(target: WorkerCore['agentBuild'], request: BuildRequest) {
  if (!target || request.build !== 'claude-code') throw new Error('Invalid agent build')
  return dispatchAgentBuild(target.store, request.id, target.dispatch)
}

async function applyTuneSave(core: WorkerCore, save: TuneSave) {
  const outcome = await core.tune(save)
  core.logger?.info({ event: `tune.${outcome}` }, 'Tune save handled')
}

function continuationDeps({ continuation, resume, chat, sandboxes }: WorkerCore): ContinueDeps {
  if (!continuation || !resume) throw new Error('Continuation is not configured')
  return { ...continuation, ...resume, chat, sandboxes }
}

async function runQueued(core: WorkerCore, q: QueueMessage, context: WorkerContext) {
  if (q.kind === 'agent-build') return queueBuild(core.agentBuild, q)
  if (q.kind === 'message') return runMessage(core, q, context)
  if (q.kind === 'change') return core.hooks.processChange(q.change)
  if (q.kind === 'continue') {
    const { teamId, channelId } = q.message
    const exclusive = await core.personal?.channelEnabled(teamId, channelId)
    return continueRun(continuationDeps(core), q, context.getRemainingTimeInMillis(), exclusive)
  }
  if (q.kind === 'link-confirmation') {
    await core.hooks.questionActions.raise(linkQuestion(q.confirmation))
    return
  }
  if (q.kind === 'tune') return applyTuneSave(core, q.save)
  if (q.kind === 'plugin-sync') return core.syncPlugins?.(q.repo)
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

/** Docker runs and agent builds go to the on-demand runner, when the stack provides one. */
function runnerWiring({ ports: { session: runs }, logger, env = {} }: WorkerHost) {
  const queueUrl = process.env['RUNNER_QUEUE_URL']
  const instanceId = process.env['RUNNER_INSTANCE_ID']
  const personal = personalChannelPolicy(env[personalChannelsSetting])
  if (!queueUrl || !instanceId)
    return {
      dispatchBuild: async () => {
        throw new Error('Runner is not configured')
      },
      personalControl: {
        approved: async () => false,
        channelEnabled: async (teamId: string, channelId: string) =>
          personal.exclusive(teamId, channelId),
        enqueue: async () => false,
        revocations: personalRevocationsFromEnv(process.env),
      },
    }
  const deps = {
    queue: sqsRunQueue(queueUrl),
    starter: ec2Starter(instanceId, undefined, undefined, dynamoDrainMarkerFromEnv(process.env)),
    runs,
    logger,
  }
  const stops = dynamoStopStoreFromEnv(process.env)
  return {
    dispatchBuild: handoffBuild(deps),
    handoff: {
      skill: handoffExecutor(deps),
      conversation: handoffConversation(deps),
      stop: (thread: ThreadKey) => stops.request(thread),
    },
    stops,
    personalControl: {
      approved: async (provider: PersonalProvider, teamId: string, channelId: string) =>
        personal.approved(provider, teamId, channelId),
      channelEnabled: async (teamId: string, channelId: string) =>
        personal.exclusive(teamId, channelId),
      enqueue: handoffPersonal(deps),
      revocations: personalRevocationsFromEnv(process.env),
    },
  }
}

/** The confirmed request is a message of its own: a full deadline, and a run that can continue. */
export const requeue = (queue: Queue) => (message: ChannelMessage) =>
  queue.send({
    message: { kind: 'message', source: 'app_mention', message },
    groupId: conversationGroup(message),
    deduplicationId: message.eventId,
  })

interface WorkerHost extends Bootstrapped {
  logger: Logger
  queueUrl: string
  keys: ReturnType<typeof ssmKeys> | undefined
}

/** The clients that post; Slack only while it is connected. */
function chatClients(config: AppConfig, ports: StoragePorts, logger: Logger) {
  const slack = config.slack && createSlackWebClients(config.slack.botToken, logger)
  const telegram = telegramChat(config, ports, logger)
  const routed = routeChat({ ...(slack && { slack }), ...(telegram && { telegram }) })
  return { routed, chat: slack ?? routed }
}

/** Skills from the GitHub API, with the credentials in force at each checkout. */
const snapshotWith = (source: ReturnType<typeof consoleGitHub>) => async (repo: string) => {
  const { github, tokens } = await source()
  const token = readTokenFor({ github }, tokens)
  const { commit, skills, githubTracker, linearTeam, adoption } = await loadSkillSnapshotFromGitHub(
    { repo, ...(token && { token }) },
  )
  return { commit, skills, githubTracker, linearTeam, adoption }
}

const maxRunMs = () => (Number(process.env['MAX_RUN_MINUTES']) || DEFAULT_MAX_RUN_MINUTES) * 60_000

/** Lambda: no `git`, no tunnel — skills come from the GitHub API, long runs continue via SQS. */
async function buildWorker(host: WorkerHost) {
  const { config, ports, env, logger, queueUrl, keys } = host
  const { routed, chat } = chatClients(config, ports, logger)
  const { handoff, stops, dispatchBuild, personalControl } = runnerWiring(host)
  const queue = sqsQueue(queueUrl)
  const control = new RunControl({ checkpoints: ports.execution.runCheckpoints })
  const secrets = keys && cachedSecrets(keys)
  const githubTokens = consoleGitHub(config, ports.config, secrets)
  const core = await compose(
    config,
    logger,
    { ...routed, progress: rememberProgress(routed.progress, control) },
    {
      storage: () => ({ ports, dataDir: '/tmp' }),
      recovery: false,
      rerun: requeue(queue),
      connectorKey: ref => env[ref],
      ...(secrets && { secrets }),
      continuation: control,
      sandboxBusy: thread => control.isBusy(thread, maxRunMs()),
      githubTokens,
      env,
      ...(handoff && { handoff }),
      ...(personalControl && { personalControl }),
      checkout: snapshotWith(githubTokens),
    },
  )
  return createWorker({
    ...core,
    rawEvents: ports.slack.rawEvents,
    chat,
    logger,
    continuation: { control, queue },
    agentBuild: { store: ports.config, dispatch: dispatchBuild },
    syncPlugins: pluginSyncer(config, ports.config, { source: githubTokens, env }),
    resume: { resume: core.resume, maxRunMs: maxRunMs() },
    personal: {
      channelEnabled: personalControl.channelEnabled,
      stop: (message, thread) =>
        stopPersonalThread(ports.integrity, personalControl.revocations, message, thread),
    },
    ...(stops && {
      runner: {
        stops,
        isDockerPi: async thread => (await core.providerOf(thread)) === 'docker-pi',
      },
    }),
  })
}

export async function stopPersonalThread(
  integrity: StoragePorts['integrity'],
  revocations: import('../runner/personal-request.js').PersonalRevocations,
  message: ChannelMessage,
  thread: ThreadKey,
) {
  const key = createHash('sha256')
    .update(JSON.stringify(['personal-stop', message.teamId, message.channelId, message.eventId]))
    .digest('hex')
  const outcome = await runOnce(integrity, key, { runId: key, type: 'personal.stop' }, () =>
    revocations.stopThread(thread),
  )
  if (!outcome.executed && outcome.reason === 'blocked')
    throw Error('Personal stop write unconfirmed')
}
/** Bootstraps once; the core is rebuilt only when the Slack connection in force changes. */
async function initWorker(): Promise<ReturnType<typeof createWorker>> {
  const logger = createLogger()
  const booted = await createBootstrap({ env: process.env, secrets: ssmSecrets() })()
  const queueUrl = process.env['QUEUE_URL']
  if (!queueUrl) throw new Error('QUEUE_URL is required')
  const keysPath = process.env[KEYS_PATH_ENV]
  const keys = keysPath ? ssmKeys(keysPath) : undefined
  const connection = currentSlack({
    store: booted.ports.config,
    config: booted.config,
    secrets: keys,
    secret: 'botToken',
  })
  let built: { for: string; worker: ReturnType<typeof buildWorker> } | undefined
  const workerFor = (access: SlackAccess | undefined) => {
    const key = JSON.stringify(access ?? null)
    if (built?.for === key) return built.worker
    const config = withSlack(booted.config, access)
    const worker = buildWorker({ ...booted, config, logger, queueUrl, keys })
    built = { for: key, worker }
    worker.catch(() => {
      if (built?.worker === worker) built = undefined
    })
    return worker
  }
  return async (event, context) => (await workerFor(await connection()))(event, context)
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
