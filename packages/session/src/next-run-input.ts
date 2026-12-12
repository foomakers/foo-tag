import type { PendingInputs } from '@learnn/collaboration'
import type { RunContext } from './sandbox-run.js'

/** A Slack thread outlives every provider session opened for it. */
export const queueKey = (channelId: string, threadTs: string) => `${channelId}:${threadTs}`

export function inputsForRun(
  { jobs, pending, threadTs }: RunContext,
  channelId: string,
  initial?: string,
): { text: string; acknowledge?(): void }[] {
  const job = jobs?.get(threadTs)
  const rows = pending?.forDelivery(queueKey(channelId, threadTs), job?.jobId) ?? []
  for (const text of job?.queuedInputs ?? []) {
    rows.push({
      text,
      acknowledge() {
        const current = jobs?.get(threadTs)
        if (current?.queuedInputs[0] === text) {
          jobs?.set(threadTs, { ...current, queuedInputs: current.queuedInputs.slice(1) })
        }
      },
    })
  }
  return initial ? [...rows, { text: initial }] : rows
}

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
