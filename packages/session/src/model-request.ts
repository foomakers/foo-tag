import type { Effort } from '@learnn/shared'
import type { Budget, BudgetBlock } from './budget/index.js'

/** Extra output tokens reserved for reasoning at each effort level. */
const REASONING_ALLOWANCE: Record<Effort, number> = { low: 1024, medium: 3072, high: 7168 }

export class BudgetRefusal extends Error {
  constructor(readonly block: BudgetBlock) {
    super(block.reason)
  }
}

/** Output cap sent and budgeted: the base plus the reasoning allowance when effort is set. */
export function outputCap(base: number, effort?: Effort): number {
  return base + (effort ? REASONING_ALLOWANCE[effort] : 0)
}

// Each mention gets a new client, but all mentions in a thread spend from the same job.
const pendingByJob = new Map<string, Promise<unknown>>()

function serializeJob<T>(jobId: string, generate: () => Promise<T>): Promise<T> {
  const previous = pendingByJob.get(jobId) ?? Promise.resolve()
  const current = previous.then(generate, generate)
  pendingByJob.set(jobId, current)
  return current.finally(() => {
    if (pendingByJob.get(jobId) === current) pendingByJob.delete(jobId)
  })
}

/**
 * Run one provider call under the budget: queued per job, bound checked before
 * sending, usage recorded once (the checked worst case when the provider gives none).
 */
export function budgetedRequest<T>(
  scope: {
    budget: Budget
    run: { runId: string; jobId: string }
    model: string
    provider: string | undefined
  },
  request: {
    maxOutputTokens: number
    signal?: AbortSignal | undefined
    promptTokens: () => Promise<number | null>
    send: () => Promise<{
      value: T
      usage: { inputTokens: number; outputTokens: number } | undefined
    }>
  },
): Promise<T> {
  const { budget, run, model, provider } = scope
  const { maxOutputTokens, signal } = request
  return serializeJob(run.jobId, async () => {
    signal?.throwIfAborted()
    const promptTokens = await request.promptTokens()
    signal?.throwIfAborted()
    const ids = { ...run, model, provider }
    const decision = await budget.check({ ...ids, promptTokens, maxOutputTokens })
    if (!decision.allowed) throw new BudgetRefusal(decision.block)
    signal?.throwIfAborted()
    const { value, usage } = await request.send()
    await budget.record({
      ...ids,
      inputTokens: usage?.inputTokens ?? promptTokens ?? 0,
      outputTokens: usage?.outputTokens ?? maxOutputTokens,
    })
    return value
  })
}
