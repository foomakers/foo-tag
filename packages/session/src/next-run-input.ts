import type { PendingInputs } from '@learnn/collaboration'
import type { RunContext } from './sandbox-run.js'
import type { JobState } from './stop-resume.js'

/** A Slack thread outlives every provider session opened for it. */
export const queueKey = (channelId: string, threadTs: string) => `${channelId}:${threadTs}`

export const previousQueueId = (job: JobState | null | undefined) =>
  job?.legacyQueueId ?? job?.jobId

interface RunInput {
  id?: number
  text: string
  acknowledge?(): void
}

function pendingForRun({ jobs, pending, threadTs }: RunContext, channelId: string): RunInput[] {
  if (!pending) return []
  const key = queueKey(channelId, threadTs)
  const job = jobs?.get(threadTs)
  if (!job?.legacyQueueId) return pending.forDelivery(key)
  const { legacyQueueId, ...migrated } = job
  const rows = pending.forDelivery(key, legacyQueueId)
  jobs?.set(threadTs, migrated)
  return rows
}

export function inputsForRun(ctx: RunContext, channelId: string, initial?: string): RunInput[] {
  const { jobs, threadTs } = ctx
  const rows = pendingForRun(ctx, channelId)
  for (const text of jobs?.get(threadTs)?.queuedInputs ?? []) {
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

// Durable rows have stable IDs. Only the head of a thread's in-memory FIFO can be sent.
const sending = new WeakMap<object, Map<number | string, Promise<boolean>>>()

/** A replacement run waits for the previous send. A rejection releases the row for retry. */
export async function deliverInput(
  ctx: RunContext,
  input: RunInput,
  send: () => Promise<boolean>,
): Promise<boolean> {
  const store = input.id === undefined ? ctx.jobs : ctx.pending
  if (!store || !input.acknowledge) return send()
  const key = input.id ?? ctx.threadTs
  const rows = sending.get(store) ?? new Map<number | string, Promise<boolean>>()
  sending.set(store, rows)
  while (rows.has(key)) {
    if (await rows.get(key)) return true
  }
  const delivery = send().catch(() => false)
  rows.set(key, delivery)
  try {
    if (!(await delivery)) return false
    input.acknowledge()
    return true
  } finally {
    rows.delete(key)
  }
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
