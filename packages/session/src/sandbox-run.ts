import { randomUUID } from 'node:crypto'
import {
  revokeRun,
  type RunCapabilityStore,
  type RunCapability,
  type SandboxProvider,
  type StartJobRequest,
} from '@learnn/execution'
import type { JobStore } from './pipeline.js'
import { beginStart, endStart, commandPending, startingRun, type JobState } from './stop-resume.js'

export interface RunIssuer extends RunCapabilityStore {
  issue(capability: RunCapability, grants?: readonly string[]): void
}

export interface RunContext {
  readonly threadTs: string
  readonly jobs?: JobStore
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
  grants: readonly string[] = [],
): Promise<{ jobId: string; cancelled: boolean }> {
  const { jobs, threadTs, execution } = ctx
  const starting = beginStart(jobs, threadTs)
  let jobId: string
  try {
    jobId = (await provider.startJob(request)).jobId
  } finally {
    endStart(jobs, threadTs, starting)
  }
  const runId = `run-${jobId}`
  const cancelled = !!starting.stop
  if (!cancelled) {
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
  const job: JobState = {
    status: 'open',
    blocks: cancelled ? ['manual_stop'] : [],
    stopPending: cancelled,
    activeRunId: runId,
    queuedInputs: jobs?.get(threadTs)?.queuedInputs ?? [],
    jobId,
  }
  jobs?.set(threadTs, job)
  await starting.stop?.(job)
  return { jobId, cancelled }
}

/** Recheck the thread after verifying the capability, immediately before sending. */
export async function sendRunInput(
  provider: SandboxProvider,
  { jobs, execution, threadTs }: RunContext,
  jobId: string,
  text: string,
): Promise<boolean> {
  const runId = `run-${jobId}`
  if (execution && !(await execution.isCapabilityValid(runId))) return false
  if (jobs) {
    const job = jobs.get(threadTs)
    if (
      job?.activeRunId !== runId ||
      job.status !== 'open' ||
      job.blocks.length ||
      commandPending(jobs, threadTs)
    )
      return false
  }
  await provider.sendInput(jobId, text)
  return true
}

export async function finishSandboxRun(
  { jobs, threadTs, execution }: RunContext,
  jobId: string,
): Promise<void> {
  const runId = `run-${jobId}`
  if (execution && !(await revokeRun(runId, execution)).revoked) {
    throw new Error('Could not revoke the finished run')
  }
  const current = jobs?.get(threadTs)
  if (
    current?.jobId === jobId &&
    current.status === 'open' &&
    current.activeRunId === runId &&
    !current.stopPending
  ) {
    jobs?.set(threadTs, { ...current, status: 'done', activeRunId: null })
  }
}
