/**
 * Dispatch a resolved `run <skill>` command to a session run, bypassing model
 * triage (AC-1). The model is never consulted to choose or run the skill — this
 * path parses, resolves and dispatches deterministically. The skill's declared
 * connectors/levels are carried through to bound the run's grants; enforcement
 * is owned by #55, not widened here (untrusted clone content never widens
 * grants).
 */
import { refinementTarget } from './refinement.js'
import type { PilotActivity } from '../metrics/activity.js'
import type { SessionTimings } from '../metrics/latency.js'
import { canStartRun, startSandboxRun, watchSandboxRun, type RunContext } from '../sandbox-run.js'
import { previousQueueId, queueKey } from '../next-run-input.js'
import { beginStart, endStart, waitForCommands } from '../stop-resume.js'
import type { Logger } from '@learnn/shared'
import type { SandboxProvider, ProposeMemory } from '@learnn/execution'
import type { Skill, SkillSet } from '@learnn/execution'
import type { SlackPublisher } from '@learnn/slack'
import {
  probeAndResume,
  type ConnectorNotice,
  type ConnectorStateStore,
  type WorkQueue,
} from '@learnn/connectors'
import {
  parseSkillCommand,
  resolveRun,
  presentAnswer,
  presentError,
  presentSkillList,
  presentStatus,
  type BudgetView,
  type InputStore,
  presentSkillUnavailable,
  presentConnectorNotice,
} from '@learnn/collaboration'

/** The declared grants bounding a run (enforced by #55, not here). */
export interface SkillGrants {
  readonly connectors: readonly string[]
  readonly levels: readonly string[]
}

/** A request to run a resolved skill. */
export interface SkillRunInvocation {
  readonly proposeMemory?: ProposeMemory | undefined
  readonly channelId: string
  readonly repo: string
  readonly skill: string
  readonly manifestPath?: string
  readonly input: string
  /** Claim the current argument at handoff. False withdraws the invocation. */
  readonly consumeInput?: () => string | false
  readonly grants: SkillGrants
}

/** Run scope plus the pilot KPI producers; every field is optional for a bare executor call. */
export type SkillRunContext = Partial<RunContext> & SkillMetrics

/** The outcome of a skill run, reported in the thread. */
export interface SkillRunResult {
  readonly jobId?: string
  readonly status: 'completed' | 'stopped' | 'failed'
  readonly output: string
  readonly reason?: 'open_failed'
}

/**
 * The executor seam the dispatch runs a skill through. It deliberately has no
 * model/triage surface — a `run` command never reaches the classifier.
 */
export interface SkillExecutor {
  run(invocation: SkillRunInvocation, ctx?: SkillRunContext): Promise<SkillRunResult>
}

export interface SkillCommandContext extends RunContext {
  readonly teamId?: string
  /** The mention being handled, for pilot KPIs. */
  readonly eventId?: string
  /** When the mention arrived; repository preparation counts toward the ready sample. */
  readonly requestedMs?: number
  readonly proposeMemory?: ProposeMemory | undefined
  readonly channelId: string
  readonly repo: string
  /** The mention being handled is already registered as an input (excluded from status's pending count). */
  readonly registered?: boolean
  readonly consumeInput?: () => string | false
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
  readonly skills: SkillSet | (() => Promise<SkillSet>)
  readonly executor: SkillExecutor
  readonly publisher: Pick<SlackPublisher, 'publishInThread'>
  readonly inputs: Pick<InputStore, 'pendingCount'>
  readonly botName: string
  readonly logger: Logger
  /** Budget used/blocks for `status`; absent ⇒ cost shown as not tracked. */
  readonly budget?: () => BudgetView
  /** When set, a skill declaring an unavailable connector is blocked (AC-4). */
  readonly connectorState?: Pick<ConnectorStateStore, 'get'>
  /** When set, `status` reports each connector's state and queue depth (AC-2/AC-4). */
  readonly connectors?: { readonly state: ConnectorStateStore; readonly queue: WorkQueue }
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

  const load = () => (typeof deps.skills === 'function' ? deps.skills() : deps.skills)
  if (command.kind === 'list') {
    await postList(deps, ctx, await load())
    return true
  }

  if (!canStartRun(ctx)) {
    await post(deps, ctx, blockedRun)
    return true
  }
  const starting = beginStart(ctx.jobs, ctx.threadTs)
  let cancelled = false
  starting.cancelDiscovery = () => {
    cancelled = true
    endStart(ctx.jobs, ctx.threadTs, starting)
  }
  let skill: Skill | null
  try {
    skill = resolveRun((await load()).runnable, command.skill)
    if (skill && (await postIfBlocked(deps, ctx, skill))) return true
    await waitForCommands(ctx.jobs, ctx.threadTs)
  } finally {
    endStart(ctx.jobs, ctx.threadTs, starting)
  }
  if (cancelled) return true
  if (skill === null) {
    deps.logger.info(
      { event: 'skill.unavailable', skill: command.skill },
      'run command named an unavailable skill',
    )
    await post(deps, ctx, presentSkillUnavailable(command.skill))
    return true
  }

  await runSkill(deps, ctx, skill, command.input)
  return true
}

async function postList(deps: SkillCommandDeps, ctx: SkillCommandContext, set: SkillSet) {
  await post(deps, ctx, listText(set))
  if (!set.unavailable && ctx.eventId) deps.activity?.answered(ctx.eventId)
}

const blockedRun = 'This job is blocked or already running. No skill was started.'

async function runSkill(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  skill: Skill,
  input: string,
): Promise<void> {
  if (!canStartRun(ctx)) return post(deps, ctx, blockedRun)

  deps.logger.info(
    { event: 'skill.run', skill: skill.name, channelId: ctx.channelId },
    'running repository skill (no model triage)',
  )
  const request = runRequest(ctx, skill, input)
  const { timings, activity } = deps
  const result = await deps.executor.run(request, { ...ctx, timings, activity })
  if (result.status === 'stopped') return
  if (result.status === 'failed') return post(deps, ctx, skillFailure(ctx, result, deps.botName))
  if (deps.publishSkill && result.jobId)
    return deps.publishSkill(ctx, request, result.jobId, result.output)
  const text =
    result.output.trim() === '' ? presentError(deps.botName) : presentAnswer(result.output)
  await post(deps, ctx, text)
}

function skillFailure(ctx: SkillCommandContext, result: SkillRunResult, botName: string): string {
  const job = ctx.jobs?.get(ctx.threadTs)
  if (job?.stopPending) return 'The session may still be running. Retry `stop` before resuming.'
  if (result.reason !== 'open_failed') return presentError(botName)
  const retry = job?.blocks.includes('manual_stop')
    ? 'Send `resume` before you retry.'
    : 'Please try again.'
  return `I couldn't start the skill session. ${retry}`
}

type RunRequest = Parameters<SkillCommandDeps['executor']['run']>[0]

function runRequest(
  ctx: SkillCommandContext,
  skill: {
    name: string
    path: string
    frontmatter: { connectors: readonly string[]; levels: RunRequest['grants']['levels'] }
  },
  input: string,
): RunRequest {
  return {
    channelId: ctx.channelId,
    ...(ctx.proposeMemory ? { proposeMemory: ctx.proposeMemory } : {}),
    repo: ctx.repo,
    skill: skill.name,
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
  for (const connector of skill.frontmatter.connectors) {
    const state = deps.connectorState?.get(connector)
    if (state?.status !== 'unavailable') continue
    deps.logger.info({ event: 'skill.blocked', skill: skill.name, connector }, 'skill blocked')
    await post(
      deps,
      ctx,
      `Skill \`${skill.name}\` is blocked: connector \`${connector}\` is unavailable (${state.reason ?? 'unavailable'}).`,
    )
    return true
  }
  return false
}

/**
 * Reply with the thread status. The status mention is already registered, so it
 * is excluded from the pending count (it is not a pending input of its own).
 */
export async function postStatus(
  deps: Pick<SkillCommandDeps, 'inputs' | 'publisher' | 'budget' | 'connectors'>,
  ctx: SkillCommandContext,
): Promise<void> {
  const mentions = Math.max(
    0,
    deps.inputs.pendingCount(ctx.channelId, ctx.threadTs) - (ctx.registered ? 1 : 0),
  )
  const job = ctx.jobs?.get(ctx.threadTs)
  const queued =
    ctx.pending?.countPending(queueKey(ctx.channelId, ctx.threadTs), previousQueueId(job)) ?? 0
  const connectors = deps.connectors?.state.list().map(c => ({
    name: c.connector,
    status: c.status,
    ...(c.reason ? { reason: c.reason } : {}),
    queued: deps.connectors?.queue.depth(c.connector) ?? 0,
  }))
  await post(
    deps,
    ctx,
    presentStatus({
      repo: ctx.repo,
      channelId: ctx.channelId,
      pending: mentions + queued + (job?.queuedInputs.length ?? 0),
      ...(deps.budget && { budget: deps.budget() }),
      ...(connectors ? { connectors } : {}),
    }),
  )
}

/** Bind connector notices to thread posting (fire-and-forget; a failed post is swallowed). */
export function makeConnectorNotifier(
  publisher: Pick<SlackPublisher, 'publishInThread'>,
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
      for (const c of deps.state.list()) {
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
  )
}

async function post(
  deps: Pick<SkillCommandDeps, 'publisher'>,
  ctx: SkillCommandContext,
  text: string,
): Promise<void> {
  await deps.publisher.publishInThread({
    channelId: ctx.channelId,
    threadTs: ctx.threadTs,
    text,
  })
}

/** Default skill-invocation prompt handed to the executor. */
function defaultSkillPrompt(invocation: SkillRunInvocation): string {
  const task = `Run the repository skill "${invocation.skill}".`
  if (!refinementTarget(invocation)) return task
  return (
    task +
    ' Propose the complete issue body as JSON with string fields "refinedBody" and "summary". Do not write to the tracker yourself.'
  )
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

  async run(invocation: SkillRunInvocation, ctx?: SkillRunContext): Promise<SkillRunResult> {
    const { requestedMs, timings, activity, ...rest } = ctx ?? {}
    const startedMs = requestedMs ?? timings?.now() ?? Date.now()
    const skill = { repo: invocation.repo, name: invocation.skill }
    const context: RunContext = {
      threadTs: '',
      ...rest,
      metrics: { startedMs, timings, activity, skill },
    }
    if (!canStartRun(context)) return { status: 'failed', output: '' }
    const grants = invocation.grants.connectors.flatMap(connector =>
      invocation.grants.levels.map(level => `${connector}:${level}`),
    )
    const job = await startSandboxRun(
      this.provider,
      {
        channelId: invocation.channelId,
        repo: invocation.repo,
        prompt: this.buildPrompt(invocation),
        ...(invocation.proposeMemory ? { proposeMemory: invocation.proposeMemory } : {}),
      },
      context,
      { grants, input: invocation.input, consumeInput: invocation.consumeInput },
    )
    if ('error' in job) return { status: 'failed', output: '', reason: 'open_failed' }
    if (job.status === 'withdrawn') return { status: 'stopped', output: '' }
    if (job.status !== 'started') return { status: job.status, output: '' }
    const result = await watchSandboxRun(this.provider, context, job.jobId)
    return { jobId: job.jobId, status: result.status, output: result.output }
  }
}
