import { randomUUID } from 'node:crypto'
import type { RunCapability, SandboxProvider, StartJobRequest } from '@learnn/execution'
import type { JobStore } from './pipeline.js'
import { beginStart, endStart, commandPending, startingRun, type JobState } from './stop-resume.js'

export interface RunIssuer {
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

export function finishSandboxRun({ jobs, threadTs }: RunContext, jobId: string): void {
  const current = jobs?.get(threadTs)
  if (
    current?.jobId === jobId &&
    current.status === 'open' &&
    current.activeRunId === `run-${jobId}` &&
    !current.stopPending
  ) {
    jobs?.set(threadTs, { ...current, status: 'done', activeRunId: null })
  }
}
