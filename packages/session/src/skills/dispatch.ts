/**
 * Dispatch a resolved `run <skill>` command to a session run, bypassing model
 * triage (AC-1). The model is never consulted to choose or run the skill — this
 * path parses, resolves and dispatches deterministically. The skill's declared
 * connectors/levels are carried through to bound the run's grants; enforcement
 * is owned by #55, not widened here (untrusted clone content never widens
 * grants).
 */
import type { AppConfig, Db, Logger } from '@learnn/shared'
import { RunTracker, type SandboxProvider, type SkillSet } from '@learnn/execution'
import type { SlackPublisher, ThreadReply } from '@learnn/slack'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Admission, hostResources } from '../admission.js'
import {
  probeAndResume,
  type ConnectorNotice,
  ConnectorStateStore,
  type WorkQueue,
} from '@learnn/connectors'
import {
  parseSkillCommand,
  resolveRun,
  presentAnswer,
  presentError,
  presentSkillList,
  presentStatus,
  type InputStore,
  presentSkillUnavailable,
  presentConnectorNotice,
  presentQueued,
  presentQueuedStarted,
  presentAtCapacity,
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
  readonly input: string
  readonly grants: SkillGrants
}

/** The outcome of a skill run, reported in the thread. */
export interface SkillRunResult {
  readonly status: 'completed' | 'stopped' | 'failed'
  readonly output: string
}

/**
 * The executor seam the dispatch runs a skill through. It deliberately has no
 * model/triage surface — a `run` command never reaches the classifier.
 */
export interface SkillExecutor {
  /** Acknowledge an opened job before delivering input or performing writes. */
  run(invocation: SkillRunInvocation, started?: () => Promise<void>): Promise<SkillRunResult>
}

/** A skill run bound to the thread it reports in; this is what the admission queue persists. */
export type SkillJob = SkillRunInvocation & { readonly threadTs: string }

export interface SkillCommandContext {
  readonly channelId: string
  readonly threadTs: string
  readonly repo: string
  /** The mention being handled is already registered as an input (excluded from status's pending count). */
  readonly registered?: boolean
}

export interface SkillCommandDeps {
  /** The validated runnable set loaded from the clone (execution). */
  readonly skills: SkillSet
  readonly admission: Admission<SkillJob>
  readonly publisher: SlackPublisher
  readonly inputs: Pick<InputStore, 'pendingCount'>
  readonly botName: string
  readonly logger: Logger
  /** When set, a skill declaring an unavailable connector is blocked (AC-4). */
  readonly connectorState?: Pick<ConnectorStateStore, 'get'>
  /** When set, `status` reports each connector's state and queue depth (AC-2/AC-4). */
  readonly connectors?: { readonly state: ConnectorStateStore; readonly queue: WorkQueue }
}

interface SkillRunner {
  readonly logger?: Logger
  readonly executor: SkillExecutor
  readonly publisher: SlackPublisher
  readonly botName: string
}

interface SkillAdmissionDeps extends SkillRunner {
  readonly db: Db
  readonly tracker?: RunTracker
  readonly limits: AppConfig['admission']
  readonly logger: Logger
  readonly channel: AppConfig['channel']
  readonly skills: SkillSet
}

function queuedRefusal(
  deps: SkillAdmissionDeps & { connectorState: ConnectorStateStore },
  job: SkillJob,
): string | undefined {
  const { channel, skills } = deps
  const skill = resolveRun(skills.runnable, job.skill)
  if (!skill || channel.channelId !== job.channelId || channel.repo !== job.repo) {
    return presentSkillUnavailable(job.skill)
  }
  const { connectors, levels } = skill.frontmatter
  if (!isDeepStrictEqual(job.grants, { connectors, levels })) {
    return 'This skill is blocked because its permissions changed. Please submit it again.'
  }
  return connectorBlock(deps, skill)
}

type RefusalDeps = Pick<SkillAdmissionDeps, 'db' | 'publisher' | 'logger'>

/** Retry the reply independently of skill slots, including after a service restart. */
async function deliverRefusal(deps: RefusalDeps, ref: string, reply: ThreadReply): Promise<void> {
  let posted = false
  let delay = 1000
  while (deps.db.open) {
    try {
      if (!posted) {
        await post(deps, reply, reply.text)
        posted = true
      }
      deps.db.prepare('DELETE FROM pending_refusals WHERE job_ref = ?').run(ref)
      return
    } catch (err) {
      if (!deps.db.open) return
      deps.logger.warn({ jobRef: ref, err }, 'retrying queued refusal')
      await new Promise(resolve => setTimeout(resolve, delay).unref())
      delay = Math.min(delay * 2, 30000)
    }
  }
}

export function restoreRefusals(deps: RefusalDeps): void {
  const rows = deps.db
    .prepare(
      'SELECT job_ref, channel_id AS channelId, thread_ts AS threadTs, text FROM pending_refusals',
    )
    .all() as (ThreadReply & { job_ref: string })[]
  for (const row of rows) void deliverRefusal(deps, row.job_ref, row)
}

/** One scheduler per service, restored before accepting new mentions. */
export function startSkillAdmission(
  deps: SkillAdmissionDeps,
  resources = hostResources(dirname(deps.db.name)),
): Admission<SkillJob> {
  const current = { ...deps, connectorState: new ConnectorStateStore(deps.db) }
  const admission = new Admission<SkillJob>({
    db: deps.db,
    tracker: deps.tracker ?? new RunTracker(),
    limits: deps.limits,
    resources,
    logger: deps.logger,
    start: async (job, queued, claim) => {
      if (claim && !(await claim.deferStart())) return
      await runSkillJob(deps, job.payload, queued, {
        started: claim?.acknowledge,
        finish: job.finish,
      })
    },
    recordRefusal: ({ ref, payload }, atCapacity) => {
      const text = atCapacity ? presentAtCapacity() : queuedRefusal(current, payload)
      if (!text) return
      const { channelId, threadTs } = payload
      deps.db
        .prepare(
          'INSERT INTO pending_refusals (job_ref, channel_id, thread_ts, text) VALUES (?, ?, ?, ?)',
        )
        .run(ref, channelId, threadTs, text)
      return () => void deliverRefusal(deps, ref, { channelId, threadTs, text })
    },
  })
  restoreRefusals(deps)
  admission.drain()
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

  if (command.kind === 'list') {
    await post(deps, ctx, listText(deps.skills))
    return true
  }

  if (command.kind === 'status') {
    await postStatus(deps, ctx)
    return true
  }

  const skill = resolveRun(deps.skills.runnable, command.skill)
  if (skill === null || !deps.admission) {
    deps.logger.info(
      { event: 'skill.unavailable', skill: command.skill },
      'run command named an unavailable skill',
    )
    await post(deps, ctx, presentSkillUnavailable(command.skill))
    return true
  }

  const refusal = connectorBlock(deps, skill)
  if (refusal) {
    await post(deps, ctx, refusal)
    return true
  }

  deps.logger.info(
    { event: 'skill.run', skill: skill.name, channelId: ctx.channelId },
    'running repository skill (no model triage)',
  )
  await submitSkillJob(deps, ctx, {
    channelId: ctx.channelId,
    repo: ctx.repo,
    skill: skill.name,
    input: command.input,
    grants: { connectors: skill.frontmatter.connectors, levels: skill.frontmatter.levels },
    threadTs: ctx.threadTs,
  })
  return true
}

/** Every runnable command shares the scheduler, including immediate starts. */
async function submitSkillJob(
  deps: SkillCommandDeps,
  ctx: SkillCommandContext,
  job: SkillJob,
): Promise<void> {
  const outcome = deps.admission.submit({ ref: randomUUID(), kind: 'skill', payload: job })
  if (outcome.kind === 'refused') await post(deps, ctx, presentAtCapacity())
  else if (outcome.kind === 'queued') await post(deps, ctx, presentQueued(outcome.position))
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
  },
): Promise<void> {
  const { threadTs, ...invocation } = job
  const ctx = { channelId: job.channelId, threadTs, repo: job.repo }
  const execute = async () => {
    try {
      return await deps.executor.run(invocation, lifecycle?.started)
    } finally {
      // A definitive failure or a completed executor also ends the claim.
      await lifecycle?.started?.()
      await lifecycle?.finish?.()
    }
  }
  const announce = async () => {
    if (fromQueue) {
      await post(deps, ctx, presentQueuedStarted())
    }
  }
  const [result, notice] = await Promise.allSettled([execute(), announce()])
  if (notice.status === 'rejected') {
    deps.logger?.warn({ err: notice.reason, threadTs }, 'queued start notice failed')
  }
  if (result.status === 'rejected') {
    return post(deps, ctx, presentError(deps.botName))
  }
  const { status, output } = result.value
  await post(
    deps,
    ctx,
    status === 'failed' || output.trim() === ''
      ? presentError(deps.botName)
      : presentAnswer(output),
  )
}

/** Check the live connector state for fresh and queued commands. */
function connectorBlock(
  deps: Pick<SkillCommandDeps, 'connectorState' | 'logger'>,
  skill: { name: string; frontmatter: { connectors: readonly string[] } },
): string | undefined {
  for (const connector of skill.frontmatter.connectors) {
    const state = deps.connectorState?.get(connector)
    if (state?.status !== 'unavailable') continue
    deps.logger.info({ event: 'skill.blocked', skill: skill.name, connector }, 'skill blocked')
    return `Skill \`${skill.name}\` is blocked: connector \`${connector}\` is unavailable (${state.reason ?? 'unavailable'}).`
  }
  return undefined
}

/**
 * Reply with the thread status. The status mention is already registered, so it
 * is excluded from the pending count (it is not a pending input of its own).
 */
export async function postStatus(
  deps: Pick<SkillCommandDeps, 'inputs' | 'publisher' | 'connectors'>,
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
      ...(connectors ? { connectors } : {}),
    }),
  )
}

/** Bind connector notices to thread posting (fire-and-forget; a failed post is swallowed). */
export function makeConnectorNotifier(
  publisher: SlackPublisher,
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

// Keep queue, start and result posts ordered without holding a slot or delaying other threads.
const pendingPosts = new WeakMap<SlackPublisher, Map<string, Promise<void>>>()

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
  return `Run the repository skill "${invocation.skill}".`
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
    started?: () => Promise<void>,
  ): Promise<SkillRunResult> {
    const job = await this.provider.startJob({
      channelId: invocation.channelId,
      repo: invocation.repo,
      prompt: this.buildPrompt(invocation),
    })
    let deliveryFailed = false
    try {
      await started?.()
      if (invocation.input !== '') await this.provider.sendInput(job.jobId, invocation.input)
    } catch {
      deliveryFailed = true
      // A stop request can race completion or fail. Keep the slot until the terminal event.
      await this.provider.stop(job.jobId).catch(() => undefined)
    }
    for await (const event of this.provider.events(job.jobId)) {
      if (event.type === 'completed' || event.type === 'stopped') break
    }
    const result = await this.provider.result(job.jobId)
    if (deliveryFailed) return { status: 'failed', output: '' }
    return { status: result.status, output: result.output }
  }
}
