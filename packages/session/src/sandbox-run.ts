import { randomUUID } from 'node:crypto'
import {
  revokeRun,
  type RunCapabilityStore,
  type Restored,
  type RunCapability,
  type SandboxJob,
  type SandboxProvider,
  type SandboxResult,
  type StartJobRequest,
} from '@learnn/execution'
import type { JobStore } from './pipeline.js'
import { jobKey, type JobConversation } from './job-key.js'
import type { PilotActivity } from './metrics/activity.js'
import type { SessionTimings } from './metrics/latency.js'
import type { PendingInputs } from '@learnn/collaboration'
import type { OpenSandbox } from './thread-sandbox.js'
import { deliverInput, inputsForRun, previousQueueId } from './next-run-input.js'
import {
  beginStart,
  endStart,
  commandPending,
  serializeCommand,
  startingRun,
  waitForCommands,
  withManualStop,
  type JobState,
} from './stop-resume.js'

export interface RunIssuer extends RunCapabilityStore {
  issue(capability: RunCapability, grants?: readonly string[]): void
}

/** Pilot KPI producers for one run: `startedMs` is when the run was requested. */
export interface RunMetrics {
  readonly startedMs: number
  readonly timings?: SessionTimings | undefined
  readonly activity?: PilotActivity | undefined
  readonly skill?: { readonly repo: string; readonly name: string }
}

export interface RunContext extends JobConversation {
  readonly metrics?: RunMetrics
  readonly jobs?: JobStore
  readonly pending?: PendingInputs
  readonly execution?: RunIssuer
  /** Chooses the sandbox of the run; absent ⇒ a new one that ends with it. */
  readonly open?: OpenSandbox
}

const CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000

export function canStartRun(ctx: RunContext): boolean {
  const { jobs } = ctx
  if (!jobs) return true
  const key = jobKey(ctx)
  const job = jobs.get(key)
  return (
    !job?.blocks.length &&
    !job?.activeRunId &&
    !startingRun(jobs, key) &&
    !commandPending(jobs, key)
  )
}

/** The thread as the budget ledger names it. */
const budgetThread = ({ teamId, channelId, threadTs }: JobConversation) =>
  teamId && threadTs ? `${teamId}/${channelId}/${threadTs}` : undefined

type StartStatus = 'started' | 'stopped' | 'failed' | 'withdrawn'

/** Conversation and skill runs share registration and startup cancellation. */
export async function startSandboxRun(
  provider: SandboxProvider,
  request: StartJobRequest,
  ctx: RunContext,
  skill?: {
    grants: readonly string[]
    input: string
    /** Claim the current argument at handoff. False withdraws the run. */
    consumeInput?: (() => Promise<string | false>) | undefined
    /** Acknowledge the opened job before any input is delivered. */
    started?: (() => Promise<void>) | undefined
  },
): Promise<{ jobId: string; status: StartStatus; restored?: Restored } | { error: unknown }> {
  const { jobs } = ctx
  const key = jobKey(ctx)
  const starting = beginStart(jobs, key)
  let opened: SandboxJob | { error: unknown }
  try {
    const thread = budgetThread(ctx)
    const start = (r: StartJobRequest) => provider.startJob(thread ? { ...r, thread } : r)
    opened = await (ctx.open ? ctx.open(request, start) : start(request))
  } catch (error) {
    opened = { error }
  }
  // Keep startup visible through the last queued control, even on a failed open.
  while (commandPending(jobs, key)) await waitForCommands(jobs, key)
  endStart(jobs, key, starting)
  if ('error' in opened) {
    await starting.stop?.(null)
    return opened
  }
  const { jobId, restored } = opened
  const job = registerRun(ctx, jobId, grantsFor(request, skill), !!starting.stop)
  if (starting.stop) {
    await starting.stop(job)
    return { jobId, status: 'stopped' }
  }
  const status = await handOff(provider, { ctx, jobId, blocked: job.blocks.length > 0 }, skill)
  return { jobId, status, ...(restored && { restored }) }
}

type Skill = Parameters<typeof startSandboxRun>[3]

const grantsFor = (request: StartJobRequest, skill: Skill) =>
  request.snapshot?.agent === 'claude-code' ? [] : (skill?.grants ?? [])

/** Acknowledge the opened job, then deliver its startup inputs. */
async function handOff(
  provider: SandboxProvider,
  { ctx, jobId, blocked }: { ctx: RunContext; jobId: string; blocked: boolean },
  skill: Skill,
): Promise<StartStatus> {
  if (blocked) {
    await finishSandboxRun(ctx, jobId, provider)
    return 'failed'
  }
  try {
    await skill?.started?.()
  } catch {
    // The job is open but its slot cannot be acknowledged: stop it rather than feed it input.
    await finishSandboxRun(ctx, jobId, provider, true)
    return 'failed'
  }
  const startup = await startupInputs(ctx, skill)
  if (typeof startup === 'string') {
    await finishSandboxRun(ctx, jobId, provider, startup === 'failed')
    return startup
  }
  return sendStartupInputs(provider, ctx, jobId, startup)
}

/** The queued inputs plus the skill argument, or why the run cannot start. */
async function startupInputs(
  ctx: RunContext,
  skill: Skill,
): Promise<Awaited<ReturnType<typeof inputsForRun>> | 'withdrawn' | 'failed'> {
  const input = skill?.consumeInput ? await skill.consumeInput() : skill?.input
  if (input === false) return 'withdrawn'
  try {
    return await inputsForRun(ctx, input)
  } catch {
    return 'failed'
  }
}

async function sendStartupInputs(
  provider: SandboxProvider,
  ctx: RunContext,
  jobId: string,
  inputs: Awaited<ReturnType<typeof inputsForRun>>,
): Promise<StartStatus> {
  for (const input of inputs) {
    try {
      const send = () => sendRunInput(provider, ctx, jobId, input.text)
      if (await deliverInput(ctx, input, send)) continue
    } catch {
      // Rejected input and lost authorization both end this attempt.
    }
    const outcome = await finishSandboxRun(ctx, jobId, provider, !!input.acknowledge)
    return outcome === 'already_stopped' ? 'stopped' : 'failed'
  }
  return 'started'
}

function registerRun(
  ctx: RunContext,
  jobId: string,
  grants: readonly string[],
  stopping: boolean,
): JobState {
  const { jobs, execution } = ctx
  const key = jobKey(ctx)
  const runId = `run-${jobId}`
  const current = jobs?.get(key)
  const legacyQueueId = previousQueueId(current)
  const generation = current?.generation ?? 1
  const { blocks, queuedInputs } = current ?? { blocks: [], queuedInputs: [] }
  const job: JobState = {
    status: 'open',
    blocks,
    stopPending: false,
    activeRunId: runId,
    queuedInputs,
    ...(legacyQueueId && { legacyQueueId }),
    jobId,
    generation,
  }
  const registered = stopping ? withManualStop(job, true) : job
  if (!registered.blocks.length) {
    execution?.issue(
      {
        runId,
        jobId,
        generation,
        token: randomUUID(),
        expiresAt: Date.now() + CAPABILITY_TTL_MS,
      },
      grants,
    )
  }
  jobs?.set(key, registered)
  return registered
}

/** Recheck the thread after verifying the capability, immediately before sending. */
export async function sendRunInput(
  provider: SandboxProvider,
  ctx: RunContext,
  jobId: string,
  text: string,
): Promise<boolean> {
  const { jobs, execution } = ctx
  const key = jobKey(ctx)
  const runId = `run-${jobId}`
  do {
    await waitForCommands(jobs, key)
    if (execution && !(await execution.isCapabilityValid(runId))) return false
  } while (commandPending(jobs, key))
  if (jobs) {
    const job = jobs.get(key)
    if (job?.activeRunId !== runId || job.status !== 'open' || job.blocks.length) return false
  }
  await provider.sendInput(jobId, text)
  return true
}

/** Capture first-ready and first-visible-output latency, and skill use, once per run. */
function runObserver(metrics: RunMetrics | undefined, jobId: string) {
  let ready = false
  let progress = false
  return {
    started() {
      if (!metrics || ready) return
      ready = true
      void metrics.timings?.capture(jobId, 'ready', metrics.startedMs)
      if (metrics.skill) void metrics.activity?.useSkill(metrics.skill.repo, metrics.skill.name)
    },
    finished(status: string) {
      if (status === 'completed') void metrics?.activity?.completeJob(jobId)
    },
    /** Called once the consumer has shown the output. */
    shown(text: string) {
      if (!metrics || progress || !text || metrics.skill) return
      progress = true
      void metrics.timings?.capture(jobId, 'progress', metrics.startedMs)
    },
  }
}

/** Forwards one provider event; true once the run has ended. */
async function relayEvent(
  event: { type: string; text?: string },
  forward: (text: string) => Promise<void>,
  observe: ReturnType<typeof runObserver>,
): Promise<boolean> {
  if (event.type === 'started') observe.started()
  if (event.type === 'output' && event.text !== undefined) {
    await forward(event.text)
    observe.shown(event.text)
  }
  return event.type === 'completed' || event.type === 'stopped'
}

/** A disconnected stream is not evidence that the remote session stopped. */
export async function watchSandboxRun(
  provider: SandboxProvider,
  ctx: RunContext,
  jobId: string,
  onOutput?: (text: string) => Promise<void>,
): Promise<SandboxResult> {
  let result: SandboxResult | undefined
  let finished: FinishStatus | undefined
  // The consumer owns the stop after its own failure; closing here would double it.
  let consumerFailed = false
  const forward = async (text: string) => {
    try {
      await onOutput?.(text)
    } catch (error) {
      consumerFailed = true
      throw error
    }
  }
  const observe = runObserver(ctx.metrics, jobId)
  try {
    for await (const event of provider.events(jobId)) {
      if (await relayEvent(event, forward, observe)) break
    }
    result = await provider.result(jobId)
    observe.finished(result.status)
  } finally {
    const close = !consumerFailed && (!result || result.disconnected)
    finished = await finishSandboxRun(ctx, jobId, close ? provider : undefined)
  }
  // A stop released this run: a stream that just ends is the cancellation, not a failure.
  return finished === 'already_stopped' && result.status === 'failed'
    ? { ...result, status: 'stopped' }
    : result
}

/** A send may reject because the provider already completed the run. */
async function closeIfRunning(provider: SandboxProvider, jobId: string): Promise<void> {
  const result = await provider.result(jobId).catch(() => undefined)
  if (!result || result.disconnected) await provider.stop(jobId)
}

/** The writes an ended run left uncertain: stated by code, never left to the agent. */
export const uncertainWrites = async (provider: SandboxProvider, jobId: string) =>
  (await provider.result(jobId).catch(() => undefined))?.uncertain

type FinishStatus = 'finished' | 'already_stopped' | 'close_pending'

export async function finishSandboxRun(
  ctx: RunContext,
  jobId: string,
  close?: SandboxProvider,
  retryable = false,
): Promise<FinishStatus> {
  const { jobs, execution } = ctx
  const runId = `run-${jobId}`
  if (execution && !(await revokeRun(runId, execution)).revoked) {
    throw new Error('Could not revoke the finished run')
  }
  if (!jobs) {
    if (close) await closeIfRunning(close, jobId)
    return 'finished'
  }
  const key = jobKey(ctx)
  const active = () => {
    const job = jobs.get(key)
    return job?.jobId === jobId &&
      job.activeRunId === runId &&
      job.status === 'open' &&
      !job.stopPending
      ? job
      : null
  }
  const finish = async (): Promise<FinishStatus> => {
    // A stop can release this run and a resume can clear its block before a send settles.
    if (!active()) return 'already_stopped'
    if (close) {
      try {
        await closeIfRunning(close, jobId)
      } catch {
        const current = active()
        if (current) jobs.set(key, { ...current, stopPending: true })
        return 'close_pending'
      }
    }
    const current = active()
    if (current) {
      jobs.set(key, {
        ...current,
        status: retryable || current.blocks.length ? 'open' : 'done',
        activeRunId: null,
      })
    }
    return 'finished'
  }
  return serializeCommand(jobs, key, finish)
}
