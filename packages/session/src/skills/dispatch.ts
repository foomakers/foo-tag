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
import type { Logger } from '@learnn/shared'
import type { SandboxJob, SandboxProvider } from '@learnn/execution'
import type { SkillSet } from '@learnn/execution'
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
  readonly channelId: string
  readonly repo: string
  readonly skill: string
  readonly manifestPath?: string
  readonly input: string
  readonly grants: SkillGrants
}

interface SkillMetrics {
  requestedMs?: number | undefined
  timings?: SessionTimings | undefined
  activity?: PilotActivity | undefined
}

/** The outcome of a skill run, reported in the thread. */
export interface SkillRunResult {
  readonly jobId?: string
  readonly status: 'completed' | 'stopped' | 'failed'
  readonly output: string
}

/**
 * The executor seam the dispatch runs a skill through. It deliberately has no
 * model/triage surface — a `run` command never reaches the classifier.
 */
export interface SkillExecutor {
  run(invocation: SkillRunInvocation, metrics?: SkillMetrics): Promise<SkillRunResult>
}

export interface SkillCommandContext {
  readonly channelId: string
  readonly threadTs: string
  readonly repo: string
  /** The mention being handled is already registered as an input (excluded from status's pending count). */
  readonly registered?: boolean
}

export interface SkillCommandDeps extends SkillMetrics {
  readonly githubTracker?: boolean | undefined
  readonly publishSkill?:
    | ((
        invocation: SkillRunInvocation,
        jobId: string,
        output: string,
        githubTracker?: boolean,
      ) => Promise<void>)
    | undefined
  /** The validated runnable set loaded from the clone (execution). */
  readonly skills: SkillSet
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

  if (command.kind === 'list') {
    await post(deps, ctx, listText(deps.skills))
    return true
  }

  if (command.kind === 'status') {
    await postStatus(deps, ctx)
    return true
  }

  const skill = resolveRun(deps.skills.runnable, command.skill)
  if (skill === null) {
    deps.logger.info(
      { event: 'skill.unavailable', skill: command.skill },
      'run command named an unavailable skill',
    )
    await post(deps, ctx, presentSkillUnavailable(command.skill))
    return true
  }

  if (await postIfBlocked(deps, ctx, skill)) return true

  deps.logger.info(
    { event: 'skill.run', skill: skill.name, channelId: ctx.channelId },
    'running repository skill (no model triage)',
  )
  const invocation = {
    channelId: ctx.channelId,
    repo: ctx.repo,
    skill: skill.name,
    manifestPath: skill.path,
    input: command.input,
    grants: { connectors: skill.frontmatter.connectors, levels: skill.frontmatter.levels },
  }
  await runAndPublish(deps, ctx, invocation)
  return true
}

async function runAndPublish(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  invocation: SkillRunInvocation,
): Promise<void> {
  const result = await deps.executor.run(invocation, {
    requestedMs: deps.requestedMs,
    timings: deps.timings,
    activity: deps.activity,
  })
  if (deps.publishSkill && result.status === 'completed' && result.jobId)
    await deps.publishSkill(invocation, result.jobId, result.output, deps.githubTracker)
  else await post(deps, ctx, presentSkillResult(deps.botName, result))
}

function presentSkillResult(botName: string, result: SkillRunResult): string {
  return result.status === 'failed' || result.output.trim() === ''
    ? presentError(botName)
    : presentAnswer(result.output)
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
  const pending = Math.max(
    0,
    deps.inputs.pendingCount(ctx.channelId, ctx.threadTs) - (ctx.registered ? 1 : 0),
  )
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
      pending,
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
  const path = invocation.manifestPath ? ' from ' + JSON.stringify(invocation.manifestPath) : ''
  const task = `Run the repository skill ${JSON.stringify(invocation.skill)}${path}.`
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

  async run(invocation: SkillRunInvocation, metrics: SkillMetrics = {}): Promise<SkillRunResult> {
    const startedMs = metrics.requestedMs ?? metrics.timings?.now() ?? Date.now()
    let job: SandboxJob | undefined
    try {
      job = await this.provider.startJob({
        channelId: invocation.channelId,
        repo: invocation.repo,
        prompt: this.buildPrompt(invocation),
        initialInput: invocation.input,
      })
      const { jobId } = job
      await this.consume(job, invocation, metrics, startedMs)
      const result = await this.provider.result(jobId)
      if (result.status === 'completed') metrics.activity?.completeJob(jobId)
      return result
    } catch {
      // A transport failure can leave an allocated job waiting for input.
      if (job) await this.provider.stop(job.jobId).catch(() => undefined)
      return { status: 'failed', output: '' }
    }
  }

  private async consume(
    { jobId, initialInputSent }: SandboxJob,
    invocation: SkillRunInvocation,
    metrics: SkillMetrics,
    startedMs: number,
  ): Promise<void> {
    let started = false
    for await (const event of this.provider.events(jobId)) {
      if (event.type === 'completed' || event.type === 'stopped') break
      if (event.type !== 'started' || started) continue
      started = true
      metrics.timings?.capture(jobId, 'ready', startedMs)
      metrics.activity?.useSkill(invocation.repo, invocation.skill)
      if (!initialInputSent && invocation.input !== '')
        await this.provider.sendInput(jobId, invocation.input)
    }
  }
}
