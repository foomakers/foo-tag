/**
 * Dispatch a resolved `run <skill>` command to a session run, bypassing model
 * triage (AC-1). The model is never consulted to choose or run the skill — this
 * path parses, resolves and dispatches deterministically. The skill's declared
 * connectors/levels are carried through to bound the run's grants; enforcement
 * is owned by #55, not widened here (untrusted clone content never widens
 * grants).
 */
import {
  type AdmissionStore,
  type AppConfig,
  type Logger,
  type ThreadRun,
  type ThreadSandbox,
} from '@learnn/shared'
import {
  RunTracker,
  type ProposeMemory,
  type SandboxProvider,
  type SkillSet,
  type StartJobRequest,
  type StartPlan,
} from '@learnn/execution'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Admission, hostResources, type Resources } from '../admission.js'
import { refinementTarget } from './refinement.js'
import type { PilotActivity } from '../metrics/activity.js'
import type { SessionTimings } from '../metrics/latency.js'
import {
  canStartRun,
  startSandboxRun,
  uncertainWrites,
  watchSandboxRun,
  type RunContext,
} from '../sandbox-run.js'
import { legacyThreadQueue, previousQueueId, queueKey } from '../next-run-input.js'
import { beginStart, commandPending, endStart, waitForCommands } from '../stop-resume.js'
import { jobKey } from '../job-key.js'
import { threadRunRecorder, type ThreadRunWrites } from '../thread-runs.js'
import {
  probeAndResume,
  type ConnectorNotice,
  type ConnectorStateStore,
  type WorkQueue,
} from '@learnn/connectors'
import {
  channelRepositories,
  parseSkillCommand,
  resolveRun,
  presentAnswer,
  presentError,
  presentSkillList,
  presentStatus,
  presentUncertainOperations,
  type UncertainOperationView,
  type BudgetView,
  type InputStore,
  presentSkillUnavailable,
  presentConnectorNotice,
  presentQueued,
  presentQueuedStarted,
  presentAtCapacity,
  presentUnauthorized,
  authorize,
  type AllowlistStore,
  type ChannelRepositories,
} from '@learnn/collaboration'
import { type ConversationPublisher, type ThreadReply, type UncertainWrite } from '@learnn/shared'

/** The declared grants bounding a run (enforced by #55, not here). */
export interface SkillGrants {
  readonly connectors: readonly string[]
  readonly levels: readonly string[]
}

/** A request to run a resolved skill. */
export interface SkillRunInvocation {
  readonly proposeMemory?: ProposeMemory | undefined
  readonly channelId: string
  /** The requester, rechecked against the allowlist when a queued job starts. */
  readonly userId?: string
  readonly repo: string
  readonly skill: string
  /** The plugin it comes from; absent for a repository skill. */
  readonly plugin?: string
  readonly manifestPath?: string
  readonly input: string
  /** Claim the current argument at handoff. False withdraws the invocation. */
  readonly consumeInput?: () => Promise<string | false>
  readonly grants: SkillGrants
  /** What its sandbox starts with, when already planned; read when the run starts, never queued. */
  readonly start?: Extract<StartPlan, { ok: true }>
  /** The channel's plugin skills, when another process resolved them; never queued. */
  readonly plugins?: StartJobRequest['plugins']
}

/** Run scope plus the pilot KPI producers; every field is optional for a bare executor call. */
export type SkillRunContext = Partial<RunContext> & SkillMetrics

/** The outcome of a skill run, reported in the thread. */
export interface SkillRunResult {
  readonly jobId?: string
  readonly status: 'completed' | 'stopped' | 'failed'
  readonly output: string
  readonly reason?: 'open_failed'
  /** Why nothing was started, as the thread is told. */
  readonly notice?: string
  /** Writes whose outcome is unknown, stated in the thread whatever the status. */
  readonly uncertain?: readonly UncertainWrite[]
}

/**
 * The executor seam the dispatch runs a skill through. It deliberately has no
 * model/triage surface — a `run` command never reaches the classifier.
 */
export interface SkillExecutor {
  /** Acknowledge an opened job (`started`) before delivering input or performing writes. */
  run(
    invocation: SkillRunInvocation,
    ctx?: SkillRunContext,
    started?: () => Promise<void>,
  ): Promise<SkillRunResult>
}

/** What the admission queue persists: a run bound to its thread, minus live callbacks. */
export type SkillJob = Omit<
  SkillRunInvocation,
  'proposeMemory' | 'consumeInput' | 'start' | 'plugins'
> & {
  readonly teamId?: string
  readonly threadTs: string
}

export interface SkillCommandContext extends RunContext {
  /** The mention being handled, for pilot KPIs. */
  readonly eventId?: string
  /** When the mention arrived; repository preparation counts toward the ready sample. */
  readonly requestedMs?: number
  readonly proposeMemory?: ProposeMemory | undefined
  readonly userId?: string
  readonly repo: string
  /** The mention being handled is already registered as an input (excluded from status's pending count). */
  readonly registered?: boolean
  readonly consumeInput?: () => Promise<string | false>
  /** Persist and deliver a repository refusal for this resolved invocation before admission. */
  readonly refuseRun?: ((invocation: SkillRunInvocation) => Promise<boolean>) | undefined
  /** Tells the thread what the run was not asked about, once nothing refuses it. */
  readonly announce?: () => Promise<void>
}

export interface SkillMetrics {
  readonly requestedMs?: number | undefined
  readonly timings?: SessionTimings | undefined
  readonly activity?: PilotActivity | undefined
}

export interface SkillCommandDeps extends Pick<SkillMetrics, 'timings' | 'activity'> {
  /** Publishes a completed run's result itself; absent means the output is posted as the answer. */
  readonly publishSkill?:
    | ((
        ctx: SkillCommandContext,
        invocation: SkillRunInvocation,
        jobId: string,
        output: string,
      ) => Promise<void>)
    | undefined
  /** The validated runnable set loaded from the clone (execution). */
  readonly skills: SkillSet | ((repo: string) => Promise<SkillSet>)
  readonly admission: Admission<SkillJob>
  readonly publisher: Pick<ConversationPublisher, 'publishInThread'>
  readonly inputs: Pick<InputStore, 'pendingCount'>
  readonly botName: string
  readonly logger: Logger
  /** Budget used/blocks for `status`; absent ⇒ cost shown as not tracked. */
  readonly budget?: () => BudgetView | Promise<BudgetView>
  /** The state of the thread's sandbox, by job key. */
  readonly sandboxState?: (conversation: string) => Promise<ThreadSandbox['state'] | 'none'>
  /** Uncertain external writes shown by `status`; absent ⇒ not listed. */
  readonly uncertainOperations?: () =>
    | readonly UncertainOperationView[]
    | Promise<readonly UncertainOperationView[]>
  /** When set, a skill declaring an unavailable connector is blocked (AC-4). */
  readonly connectorState?: Pick<ConnectorStateStore, 'get'>
  /** When set, `status` reports each connector's state and queue depth (AC-2/AC-4). */
  readonly connectors?: { readonly state: ConnectorStateStore; readonly queue: WorkQueue }
}

interface SkillRunner extends Pick<SkillMetrics, 'timings' | 'activity'> {
  readonly publishSkill?: SkillCommandDeps['publishSkill']
  readonly logger?: Logger
  readonly executor: SkillExecutor
  readonly publisher: Pick<ConversationPublisher, 'publishInThread'>
  readonly botName: string
}

interface SkillAdmissionDeps extends SkillRunner {
  readonly store: AdmissionStore & ThreadRunWrites
  /** Directory whose free disk space gates admission (the data directory). */
  readonly dataDir: string
  /** Connector state consulted when a queued job is dequeued. */
  readonly connectorState: Pick<ConnectorStateStore, 'get'>
  readonly tracker?: RunTracker
  readonly limits: AppConfig['admission']
  readonly logger: Logger
  readonly channels: AppConfig['channels']
  /** The channel's repositories now; default: its binding's own. */
  readonly repositories?: (channelId: string) => Promise<ChannelRepositories>
  /** The runnable set of one of the channel's repositories. */
  readonly skills: SkillSet | ((channelId: string, repo: string) => Promise<SkillSet>)
  /** When set, the requester is authorized again at dequeue; a store that cannot answer denies. */
  readonly allowlist?: Pick<AllowlistStore, 'isAllowed'>
}

async function stillAllowed(deps: SkillAdmissionDeps, job: SkillJob): Promise<boolean> {
  if (!deps.allowlist) return true
  try {
    return !!job.userId && (await authorize(deps.allowlist, job.channelId, job.userId))
  } catch {
    return false
  }
}

async function queuedRefusal(deps: SkillAdmissionDeps, job: SkillJob): Promise<string | undefined> {
  const { channelId, repo } = job
  if (!(await stillAllowed(deps, job))) return presentUnauthorized()
  const binding = deps.channels.find(c => c.channelId === channelId)
  const { allowed } =
    (await deps.repositories?.(channelId)) ?? channelRepositories(binding, undefined)
  if (!allowed.includes(repo)) return presentSkillUnavailable(job.skill)
  const skills =
    typeof deps.skills === 'function' ? await deps.skills(channelId, repo) : deps.skills
  const skill = resolveRun(skills.runnable, job.skill)
  if (!skill) return presentSkillUnavailable(job.skill)
  const { connectors, levels } = skill.frontmatter
  const sameSource = job.plugin === skill.plugin?.plugin
  if (!sameSource || !isDeepStrictEqual(job.grants, { connectors, levels })) {
    return 'This skill is blocked because its permissions changed. Please submit it again.'
  }
  return await connectorBlock(deps, skill)
}

type RefusalDeps = Pick<SkillAdmissionDeps, 'store' | 'publisher' | 'logger'>

/** Retry the reply independently of skill slots, including after a service restart. */
async function deliverRefusal(deps: RefusalDeps, ref: string, reply: ThreadReply): Promise<void> {
  let posted = false
  let delay = 1000
  while (deps.store.isOpen()) {
    try {
      if (!posted) {
        await post(deps, reply, reply.text)
        posted = true
      }
      await deps.store.deleteRefusal(ref)
      return
    } catch (err) {
      if (!deps.store.isOpen()) return
      deps.logger.warn({ jobRef: ref, err }, 'retrying queued refusal')
      await new Promise(resolve => setTimeout(resolve, delay).unref())
      delay = Math.min(delay * 2, 30000)
    }
  }
}

export async function restoreRefusals(deps: RefusalDeps): Promise<void> {
  for (const { ref, ...reply } of await deps.store.listRefusals())
    void deliverRefusal(deps, ref, reply)
}

/** One scheduler per service, restored before accepting new mentions. */
export async function startSkillAdmission(
  deps: SkillAdmissionDeps,
  resources: () => Resources = hostResources(deps.dataDir),
): Promise<Admission<SkillJob>> {
  const records = threadRunRecorder(deps.store, deps.logger)
  const record = (job: { ref: string; payload: SkillJob }, state: ThreadRun['state']) =>
    records.put({ teamId: '', ...job.payload, id: job.ref, state })
  const admission = new Admission<SkillJob>({
    store: deps.store,
    tracker: deps.tracker ?? new RunTracker(),
    limits: deps.limits,
    resources,
    logger: deps.logger,
    onQueued: job => void record(job, 'queued'),
    start: async (job, queued, claim) => {
      if (claim && !(await claim.deferStart())) return
      void record(job, 'running')
      try {
        await runSkillJob(deps, job.payload, queued, {
          started: claim?.acknowledge,
          finish: job.finish,
          live: liveRuns.get(job.ref),
        })
        liveRuns.delete(job.ref)
      } finally {
        await records.end(job.ref)
      }
    },
    recordRefusal: async ({ ref, payload }, atCapacity) => {
      const text = atCapacity ? presentAtCapacity() : await queuedRefusal(deps, payload)
      if (!text) return
      const { channelId, threadTs } = payload
      return {
        row: { ref, channelId, threadTs, text },
        notify: () => {
          void records.end(ref)
          void deliverRefusal(deps, ref, { channelId, threadTs, text })
        },
      }
    },
  })
  await admission.ready
  await restoreRefusals(deps)
  await admission.drain()
  return admission
}

/**
 * Handle a stripped mention as a `run`/`skills` command. Returns `true` when it
 * was a command (handled here, no triage), `false` when it is not one and the
 * caller should route it through the normal pipeline.
 *
 * - `skills` lists the runnable set with declared connectors (or reports none).
 * - `status` replies with repo/channel, pending inputs and cost (not yet tracked).
 * - `run <skill>: <input>` resolves the name; unknown/invalid → unavailable,
 *   nothing runs (AC-3); resolved → dispatched to the executor (AC-1).
 */
export async function handleSkillCommand(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  text: string,
): Promise<boolean> {
  const command = parseSkillCommand(text)
  if (command === null) return false

  if (command.kind === 'status') {
    await postStatus(deps, ctx)
    return true
  }
  if (command.kind === 'list') {
    await postList(deps, ctx, await skillCatalog(deps.skills, ctx.repo))
    return true
  }
  return dispatchRun(deps, ctx, command.skill, command.input)
}

const skillCatalog = (skills: SkillCommandDeps['skills'], repo: string) =>
  typeof skills === 'function' ? skills(repo) : skills

async function resolveSkill(deps: SkillCommandDeps, ctx: SkillCommandContext, name: string) {
  const first = await skillCatalog(deps.skills, ctx.repo)
  // App-mode dispatch can recover once from a transient checkout failure.
  const set = first.unavailable && ctx.refuseRun ? await skillCatalog(deps.skills, ctx.repo) : first
  return resolveRun(set.runnable, name)
}

async function refuseBlockedRun(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  name: string,
  input: string,
): Promise<boolean> {
  // An addressed run still gets the repository denial when the thread cannot start.
  if (ctx.refuseRun) {
    const skill = await resolveSkill(deps, ctx, name)
    if (skill && (await ctx.refuseRun(runRequest(ctx, skill, input)))) return true
  }
  await post(deps, ctx, blockedRun)
  return true
}

async function dispatchRun(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  name: string,
  input: string,
): Promise<boolean> {
  if (!canStartRun(ctx)) return refuseBlockedRun(deps, ctx, name, input)
  const key = jobKey(ctx)
  const starting = beginStart(ctx.jobs, key)
  let cancelled = false
  starting.cancelDiscovery = () => {
    cancelled = true
    endStart(ctx.jobs, key, starting)
  }
  let invocation: SkillRunInvocation | undefined
  try {
    const skill = await resolveSkill(deps, ctx, name)
    if (skill) {
      invocation = runRequest(ctx, skill, input)
      if (await ctx.refuseRun?.(invocation)) return true
      if (await postIfBlocked(deps, ctx, skill)) return true
    }
    while (commandPending(ctx.jobs, key)) await waitForCommands(ctx.jobs, key)
  } finally {
    endStart(ctx.jobs, key, starting)
  }
  if (cancelled) return true
  if (!invocation) {
    deps.logger.info(
      { event: 'skill.unavailable', skill: name },
      'run command named an unavailable skill',
    )
    await post(deps, ctx, presentSkillUnavailable(name))
    return true
  }

  await runSkill(deps, ctx, invocation)
  return true
}

async function postList(deps: SkillCommandDeps, ctx: SkillCommandContext, set: SkillSet) {
  await post(deps, ctx, listText(set))
  if (!set.unavailable && ctx.eventId) void deps.activity?.answered(ctx.eventId)
}

const blockedRun = 'This job is blocked or already running. No skill was started.'

async function runSkill(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  invocation: SkillRunInvocation,
): Promise<void> {
  if (!canStartRun(ctx)) return post(deps, ctx, blockedRun)
  // A caller without shared admission cannot start runs.
  if (!(deps as Partial<SkillCommandDeps>).admission)
    return post(deps, ctx, presentSkillUnavailable(invocation.skill))

  deps.logger.info(
    { event: 'skill.run', skill: invocation.skill, channelId: ctx.channelId },
    'running repository skill (no model triage)',
  )
  await ctx.announce?.()
  await submitSkillJob(deps, ctx, invocation)
}

function skillFailure(ctx: SkillCommandContext, result: SkillRunResult, botName: string): string {
  const job = ctx.jobs?.get(jobKey(ctx))
  if (job?.stopPending) return 'The session may still be running. Retry `stop` before resuming.'
  if (result.notice) return result.notice
  if (result.reason !== 'open_failed') return presentError(botName)
  const retry = job?.blocks.includes('manual_stop')
    ? 'Send `resume` before you retry.'
    : 'Please try again.'
  return `I couldn't start the skill session. ${retry}`
}

function runRequest(
  ctx: SkillCommandContext,
  skill: {
    name: string
    path: string
    frontmatter: { connectors: readonly string[]; levels: readonly string[] }
    plugin?: { plugin: string }
  },
  input: string,
): SkillRunInvocation {
  return {
    channelId: ctx.channelId,
    ...(ctx.userId && { userId: ctx.userId }),
    ...(ctx.proposeMemory ? { proposeMemory: ctx.proposeMemory } : {}),
    repo: ctx.repo,
    skill: skill.name,
    ...(skill.plugin && { plugin: skill.plugin.plugin }),
    manifestPath: skill.path,
    input,
    ...(ctx.consumeInput && { consumeInput: ctx.consumeInput }),
    grants: { connectors: skill.frontmatter.connectors, levels: skill.frontmatter.levels },
  }
}

/** Post the reason and return true when a declared connector is unavailable (AC-4). */
async function postIfBlocked(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  skill: { name: string; frontmatter: { connectors: readonly string[] } },
): Promise<boolean> {
  const refusal = await connectorBlock(deps, skill)
  if (refusal) await post(deps, ctx, refusal)
  return refusal !== undefined
}

/** Live callbacks and thread state of jobs submitted by this process; a queue restored after a restart has none. */
interface LiveRun {
  readonly ctx: SkillCommandContext
  readonly request: SkillRunInvocation
  /** The caller's publisher: a reply through it also claims the triggering input. */
  readonly publisher: Pick<ConversationPublisher, 'publishInThread'>
}
const liveRuns = new Map<string, LiveRun>()

/** Every runnable command shares the scheduler, including immediate starts. */
async function submitSkillJob(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  request: SkillRunInvocation,
): Promise<void> {
  const { channelId, userId, repo, skill, plugin, input, grants } = request
  const job: SkillJob = {
    channelId,
    ...(userId && { userId }),
    repo,
    skill,
    ...(plugin && { plugin }),
    input,
    grants,
    ...(ctx.teamId && { teamId: ctx.teamId }),
    threadTs: ctx.threadTs,
    ...(request.manifestPath && { manifestPath: request.manifestPath }),
  }
  const ref = randomUUID()
  liveRuns.set(ref, { ctx, request, publisher: deps.publisher })
  const outcome = await deps.admission.submit({ ref, kind: 'skill', payload: job })
  if (outcome.kind === 'refused') {
    liveRuns.delete(ref)
    await post(deps, ctx, presentAtCapacity())
  } else if (outcome.kind === 'queued') await post(deps, ctx, presentQueued(outcome.position))
  else await outcome.done
}

/** The executor owns the slot. Notification completion still belongs to the caller. */
export async function runSkillJob(
  deps: SkillRunner,
  job: SkillJob,
  fromQueue: boolean,
  lifecycle?: {
    started: (() => Promise<void>) | undefined
    finish: (() => Promise<void>) | undefined
    live?: LiveRun | undefined
  },
): Promise<void> {
  const { teamId, threadTs, ...persisted } = job
  const live = lifecycle?.live
  const out = live ? { ...deps, publisher: live.publisher } : deps
  const ctx = live?.ctx ?? { teamId, channelId: job.channelId, threadTs, repo: job.repo }
  const invocation = live?.request ?? persisted
  const execute = async () => {
    try {
      return await deps.executor.run(
        invocation,
        { ...ctx, timings: deps.timings, activity: deps.activity },
        lifecycle?.started,
      )
    } finally {
      // A definitive failure or a completed executor also ends the claim.
      await lifecycle?.started?.()
      await lifecycle?.finish?.()
    }
  }
  const announce = async () => {
    if (fromQueue) {
      await post(out, ctx, presentQueuedStarted())
    }
  }
  const [result, notice] = await Promise.allSettled([execute(), announce()])
  if (notice.status === 'rejected') {
    deps.logger?.warn({ err: notice.reason, threadTs }, 'queued start notice failed')
  }
  if (result.status === 'rejected') return post(out, ctx, presentError(deps.botName))
  try {
    await postResult(out, ctx, invocation, result.value)
  } finally {
    await postUncertain(out, ctx, result.value)
  }
}

async function postUncertain(
  deps: SkillRunner,
  ctx: SkillCommandContext,
  { uncertain }: SkillRunResult,
): Promise<void> {
  if (uncertain) await post(deps, ctx, presentUncertainOperations(uncertain))
}

async function postResult(
  deps: SkillRunner,
  ctx: SkillCommandContext,
  invocation: SkillRunInvocation,
  result: SkillRunResult,
): Promise<void> {
  const { status, output } = result
  if (status === 'stopped') return
  if (status === 'failed') return post(deps, ctx, skillFailure(ctx, result, deps.botName))
  if (deps.publishSkill && result.jobId)
    return deps.publishSkill(ctx, invocation, result.jobId, output)
  await post(deps, ctx, output.trim() === '' ? presentError(deps.botName) : presentAnswer(output))
}
/** Check the live connector state for fresh and queued commands. */
async function connectorBlock(
  deps: Pick<SkillCommandDeps, 'connectorState' | 'logger'>,
  skill: { name: string; frontmatter: { connectors: readonly string[] } },
): Promise<string | undefined> {
  for (const connector of skill.frontmatter.connectors) {
    const state = await deps.connectorState?.get(connector)
    if (state?.status !== 'unavailable') continue
    deps.logger.info({ event: 'skill.blocked', skill: skill.name, connector }, 'skill blocked')
    return `Skill \`${skill.name}\` is blocked: connector \`${connector}\` is unavailable (${state.reason ?? 'unavailable'}).`
  }
  return undefined
}

async function connectorViews(deps: Pick<SkillCommandDeps, 'connectors'>) {
  const { connectors } = deps
  if (!connectors) return undefined
  // `mcp:` rows are the gateway's: they block no skill and belong to no thread (ADR-016).
  const trackers = (await connectors.state.list()).filter(c => !c.connector.startsWith('mcp:'))
  return Promise.all(
    trackers.map(async c => ({
      name: c.connector,
      status: c.status,
      ...(c.reason ? { reason: c.reason } : {}),
      queued: await connectors.queue.depth(c.connector),
    })),
  )
}

async function pendingInputs(
  { inputs }: Pick<SkillCommandDeps, 'inputs'>,
  ctx: SkillCommandContext,
) {
  const mentions = Math.max(
    0,
    (await inputs.pendingCount(ctx.channelId, ctx.threadTs)) - (ctx.registered ? 1 : 0),
  )
  const job = ctx.jobs?.get(jobKey(ctx))
  const queued =
    (await ctx.pending?.countPending(
      queueKey(ctx),
      previousQueueId(job),
      legacyThreadQueue(ctx),
    )) ?? 0
  return mentions + queued + (job?.queuedInputs.length ?? 0)
}

/**
 * Reply with the thread status. The status mention is already registered, so it
 * is excluded from the pending count (it is not a pending input of its own).
 */
export async function postStatus(
  deps: Pick<
    SkillCommandDeps,
    'inputs' | 'publisher' | 'budget' | 'connectors' | 'uncertainOperations' | 'sandboxState'
  >,
  ctx: SkillCommandContext,
): Promise<void> {
  const pending = await pendingInputs(deps, ctx)
  const connectors = await connectorViews(deps)
  await post(
    deps,
    ctx,
    presentStatus({
      repo: ctx.repo,
      channelId: ctx.channelId,
      pending,
      ...(deps.sandboxState && { sandbox: await deps.sandboxState(jobKey(ctx)) }),
      ...(deps.budget && { budget: await deps.budget() }),
      ...(connectors ? { connectors } : {}),
      ...(deps.uncertainOperations ? { uncertain: await deps.uncertainOperations() } : {}),
    }),
  )
}

/** Bind connector notices to thread posting (fire-and-forget; a failed post is swallowed). */
export function makeConnectorNotifier(
  publisher: Pick<ConversationPublisher, 'publishInThread'>,
  target: { channelId: string; threadTs: string },
): (notice: ConnectorNotice) => void {
  return notice => {
    void publisher
      .publishInThread({ ...target, text: presentConnectorNotice(notice) })
      .catch(() => undefined)
  }
}

export interface ConnectorRecoveryDeps {
  readonly state: ConnectorStateStore
  readonly queue: WorkQueue
  readonly handler: (payload: string) => Promise<void | 'blocked'>
  readonly notify: (notice: ConnectorNotice) => void
  readonly probe: () => Promise<unknown>
  readonly intervalMs: number
}
/** Probe unavailable connectors on an interval (revoked ones are skipped by probeAndResume). */
export function startConnectorRecovery(deps: ConnectorRecoveryDeps): { stop(): void } {
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    void (async () => {
      for (const c of await deps.state.list()) {
        if (c.status !== 'unavailable') continue
        await probeAndResume(c.connector, deps.probe, deps).catch(() => undefined)
      }
    })().finally(() => {
      running = false
    })
  }, deps.intervalMs)
  return { stop: () => clearInterval(timer) }
}

function listText(skills: SkillSet): string {
  return presentSkillList(
    skills.runnable.map(skill => ({
      name: skill.name,
      connectors: skill.frontmatter.connectors,
    })),
    skills.excluded,
  )
}

// Keep queue, start and result posts ordered without holding a slot or delaying other threads.
const pendingPosts = new WeakMap<
  Pick<ConversationPublisher, 'publishInThread'>,
  Map<string, Promise<void>>
>()

async function post(
  deps: Pick<SkillCommandDeps, 'publisher'>,
  ctx: Pick<SkillCommandContext, 'channelId' | 'threadTs'>,
  text: string,
): Promise<void> {
  const { publisher } = deps
  const { channelId, threadTs } = ctx
  const key = `${channelId}:${threadTs}`
  const threads = pendingPosts.get(publisher) ?? new Map<string, Promise<void>>()
  pendingPosts.set(publisher, threads)
  const previous = threads.get(key)
  const send = () => publisher.publishInThread({ channelId, threadTs, text })
  const sent = previous ? previous.then(send, send) : send()
  threads.set(key, sent)
  try {
    await sent
  } finally {
    if (threads.get(key) === sent) threads.delete(key)
  }
}

/** Default skill-invocation prompt handed to the executor. */
function defaultSkillPrompt(invocation: SkillRunInvocation): string {
  const { skill, plugin } = invocation
  if (plugin) return `Run the skill "${skill}" of the plugin "${plugin}".`
  const task = `Run the repository skill "${skill}".`
  if (!refinementTarget(invocation)) return task
  return (
    task +
    ' Propose the complete issue body as JSON with string fields "refinedBody" and "summary". Do not write to the tracker yourself.'
  )
}

function runContext(invocation: SkillRunInvocation, ctx?: SkillRunContext): RunContext {
  const { requestedMs, timings, activity, ...rest } = ctx ?? {}
  const startedMs = requestedMs ?? timings?.now() ?? Date.now()
  const skill = { repo: invocation.repo, name: invocation.skill }
  return {
    threadTs: '',
    ...rest,
    channelId: invocation.channelId,
    metrics: { startedMs, timings, activity, skill },
  }
}

interface Tracked {
  jobId?: string
  stopFailed: boolean
}

/**
 * A `SkillExecutor` over the five-operation `SandboxProvider` (ADR-004): start a
 * job, feed the initial input (skipped when empty — the empty-input edge runs
 * with no input), consume events to a terminal state, and return the result.
 * No model is involved — the skill is chosen deterministically upstream.
 */
export class SandboxSkillExecutor implements SkillExecutor {
  constructor(
    private readonly provider: SandboxProvider,
    private readonly buildPrompt: (invocation: SkillRunInvocation) => string = defaultSkillPrompt,
  ) {}

  async run(
    invocation: SkillRunInvocation,
    ctx?: SkillRunContext,
    started?: () => Promise<void>,
  ): Promise<SkillRunResult> {
    const tracked: Tracked = { stopFailed: false }
    const result = await this.runJob(tracked, invocation, ctx, started)
    const uncertain = tracked.jobId && (await uncertainWrites(this.provider, tracked.jobId))
    return uncertain ? { ...result, uncertain } : result
  }

  private async runJob(
    tracked: Tracked,
    invocation: SkillRunInvocation,
    ctx?: SkillRunContext,
    started?: () => Promise<void>,
  ): Promise<SkillRunResult> {
    const context = runContext(invocation, ctx)
    if (!canStartRun(context)) return { status: 'failed', output: '' }
    const grants = invocation.grants.connectors.flatMap(connector =>
      invocation.grants.levels.map(level => `${connector}:${level}`),
    )
    const provider = this.track(tracked)
    const job = await startSandboxRun(provider, this.request(invocation, context), context, {
      grants,
      input: invocation.input,
      consumeInput: invocation.consumeInput,
      started,
    }).catch(error => ({ error }))
    const openedJob = tracked.jobId
    if (openedJob !== undefined && ('error' in job || job.status === 'failed')) {
      // A failed handoff keeps the slot until the opened job reaches a terminal event.
      await this.drain(openedJob, () => tracked.stopFailed)
      return { status: 'failed', output: '' }
    }
    if ('error' in job) return { status: 'failed', output: '', reason: 'open_failed' }
    if (job.status === 'withdrawn') return { status: 'stopped', output: '' }
    if (job.status !== 'started') return { status: job.status, output: '' }
    const result = await watchSandboxRun(this.provider, context, job.jobId)
    return { jobId: job.jobId, status: result.status, output: result.output }
  }

  private request(invocation: SkillRunInvocation, ctx: RunContext): StartJobRequest {
    const { channelId, repo, userId, skill, plugin, plugins, start, proposeMemory } = invocation
    const { teamId = '', threadTs } = ctx
    return {
      channelId,
      ...(userId && { requester: { teamId, channelId, threadTs, userId } }),
      repo,
      prompt: this.buildPrompt(invocation),
      ...(plugin && { pluginSkill: skill }),
      ...(plugins && { plugins }),
      ...(start?.snapshot && { snapshot: start.snapshot }),
      ...(proposeMemory && { proposeMemory }),
    }
  }

  /** The provider, recording the opened job and whether its last stop failed. */
  private track(state: Tracked): SandboxProvider {
    const { provider } = this
    return {
      startJob: async request => {
        const opened = await provider.startJob(request)
        state.jobId = opened.jobId
        return opened
      },
      sendInput: (id, input) => provider.sendInput(id, input),
      events: id => provider.events(id),
      stop: async id => {
        try {
          await provider.stop(id)
          state.stopFailed = false
        } catch (error) {
          state.stopFailed = true
          throw error
        }
      },
      result: id => provider.result(id),
    }
  }

  /** Wait for a terminal event; a stop that failed is retried until the provider confirms it. */
  private async drain(jobId: string, stopFailed: () => boolean): Promise<void> {
    for await (const event of this.provider.events(jobId)) {
      if (event.type === 'completed' || event.type === 'stopped') break
    }
    let delay = 1000
    while (stopFailed()) {
      try {
        await this.provider.stop(jobId)
        return
      } catch {
        await new Promise(resolve => setTimeout(resolve, delay))
        delay = Math.min(delay * 2, 30000)
      }
    }
  }
}
