import { randomUUID } from 'node:crypto'
import {
  revokeRun,
  type RunCapabilityStore,
  type RunCapability,
  type SandboxJob,
  type SandboxProvider,
  type SandboxResult,
  type StartJobRequest,
} from '@learnn/execution'
import type { JobStore } from './pipeline.js'
import type { PendingInputs } from '@learnn/collaboration'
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

export interface RunContext {
  readonly threadTs: string
  readonly jobs?: JobStore
  readonly pending?: PendingInputs
  readonly execution?: RunIssuer
}

const CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000

export function canStartRun({ jobs, threadTs }: RunContext): boolean {
  if (!jobs) return true
  const job = jobs.get(threadTs)
  return (
    !job?.blocks.length &&
    !job?.activeRunId &&
    !startingRun(jobs, threadTs) &&
    !commandPending(jobs, threadTs)
  )
}

/** Conversation and skill runs share registration and startup cancellation. */
export async function startSandboxRun(
  provider: SandboxProvider,
  request: StartJobRequest,
  ctx: RunContext,
  skill?: { grants: readonly string[]; input: string },
): Promise<{ jobId: string; cancelled: boolean } | { error: unknown }> {
  const { jobs, threadTs } = ctx
  const starting = beginStart(jobs, threadTs)
  let opened: SandboxJob | { error: unknown }
  try {
    opened = await provider.startJob(request)
  } catch (error) {
    opened = { error }
  }
  // Keep startup visible through the last queued control, even on a failed open.
  while (commandPending(jobs, threadTs)) await waitForCommands(jobs, threadTs)
  endStart(jobs, threadTs, starting)
  if ('error' in opened) {
    await starting.stop?.(null)
    return opened
  }
  const { jobId } = opened
  const { grants = [], input } = skill ?? {}
  const job = registerRun(ctx, jobId, grants, !!starting.stop)
  if (starting.stop) await starting.stop(job)
  else if (job.blocks.length) await finishSandboxRun(ctx, jobId, provider)
  else {
    let inputs: ReturnType<typeof inputsForRun>
    try {
      inputs = inputsForRun(ctx, request.channelId, input)
    } catch {
      await finishSandboxRun(ctx, jobId, provider, true)
      return { jobId, cancelled: true }
    }
    return { jobId, cancelled: !(await sendStartupInputs(provider, ctx, jobId, inputs)) }
  }
  return { jobId, cancelled: true }
}

async function sendStartupInputs(
  provider: SandboxProvider,
  ctx: RunContext,
  jobId: string,
  inputs: ReturnType<typeof inputsForRun>,
): Promise<boolean> {
  for (const input of inputs) {
    try {
      const send = () => sendRunInput(provider, ctx, jobId, input.text)
      if (await deliverInput(ctx, input, send)) continue
    } catch {
      // Rejected input and lost authorization both end this attempt.
    }
    await finishSandboxRun(ctx, jobId, provider, !!input.acknowledge)
    return false
  }
  return true
}

function registerRun(
  { jobs, threadTs, execution }: RunContext,
  jobId: string,
  grants: readonly string[],
  stopping: boolean,
): JobState {
  const runId = `run-${jobId}`
  const current = jobs?.get(threadTs)
  const legacyQueueId = previousQueueId(current)
  const { blocks, queuedInputs } = current ?? { blocks: [], queuedInputs: [] }
  const job: JobState = {
    status: 'open',
    blocks,
    stopPending: false,
    activeRunId: runId,
    queuedInputs,
    ...(legacyQueueId && { legacyQueueId }),
    jobId,
  }
  const registered = stopping ? withManualStop(job, true) : job
  if (!registered.blocks.length) {
    execution?.issue(
      {
        runId,
        jobId,
        generation: 1,
        token: randomUUID(),
        expiresAt: Date.now() + CAPABILITY_TTL_MS,
      },
      grants,
    )
  }
  jobs?.set(threadTs, registered)
  return registered
}

/** Recheck the thread after verifying the capability, immediately before sending. */
export async function sendRunInput(
  provider: SandboxProvider,
  { jobs, execution, threadTs }: RunContext,
  jobId: string,
  text: string,
): Promise<boolean> {
  const runId = `run-${jobId}`
  do {
    await waitForCommands(jobs, threadTs)
    if (execution && !(await execution.isCapabilityValid(runId))) return false
  } while (commandPending(jobs, threadTs))
  if (jobs) {
    const job = jobs.get(threadTs)
    if (job?.activeRunId !== runId || job.status !== 'open' || job.blocks.length) return false
  }
  await provider.sendInput(jobId, text)
  return true
}

/** A disconnected stream is not evidence that the remote session stopped. */
export async function watchSandboxRun(
  provider: SandboxProvider,
  ctx: RunContext,
  jobId: string,
  onOutput?: (text: string) => Promise<void>,
): Promise<SandboxResult> {
  let result: SandboxResult | undefined
  try {
    for await (const event of provider.events(jobId)) {
      if (event.type === 'output') await onOutput?.(event.text)
      if (event.type === 'completed' || event.type === 'stopped') break
    }
    result = await provider.result(jobId)
    return result
  } finally {
    await finishSandboxRun(ctx, jobId, !result || result.disconnected ? provider : undefined)
  }
}

/** A send may reject because the provider already completed the run. */
async function closeIfRunning(provider: SandboxProvider, jobId: string): Promise<void> {
  const result = await provider.result(jobId).catch(() => undefined)
  if (!result || result.disconnected) await provider.stop(jobId)
}

async function finishSandboxRun(
  { jobs, threadTs, execution }: RunContext,
  jobId: string,
  close?: SandboxProvider,
  retryable = false,
): Promise<void> {
  const runId = `run-${jobId}`
  if (execution && !(await revokeRun(runId, execution)).revoked) {
    throw new Error('Could not revoke the finished run')
  }
  if (!jobs) return close && closeIfRunning(close, jobId)
  const active = () => {
    const job = jobs.get(threadTs)
    return job?.jobId === jobId &&
      job.activeRunId === runId &&
      job.status === 'open' &&
      !job.stopPending
      ? job
      : null
  }
  const finish = async () => {
    if (close) {
      if (!active()) return
      try {
        await closeIfRunning(close, jobId)
      } catch {
        const current = active()
        if (current) jobs.set(threadTs, { ...current, stopPending: true })
        return
      }
    }
    const current = active()
    if (current) {
      jobs.set(threadTs, {
        ...current,
        status: retryable || current.blocks.length ? 'open' : 'done',
        activeRunId: null,
      })
    }
  }
  return serializeCommand(jobs, threadTs, finish)
}
