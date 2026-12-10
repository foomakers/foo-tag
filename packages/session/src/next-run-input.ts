import type { PendingInputs } from '@learnn/collaboration'

/**
 * Inputs for a job's next run: the pending queue (taken and cleared atomically
 * through Collaboration's contract) followed by inputs that arrived idle after
 * the previous run ended — overall FIFO. Empty ⇒ the run proceeds with none.
 */
export function composeNextRunInput(
  deps: { pending: Pick<PendingInputs, 'takePending'> },
  jobId: string,
  idleInputs: readonly string[] = [],
): string[] {
  return [...deps.pending.takePending(jobId), ...idleInputs]
}
