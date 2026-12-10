export interface ProxyRequest {
  readonly runId: string
  readonly jobId: string
  readonly model: string
  readonly promptTokens: number
  readonly maxOutputTokens: number
}

export interface ProxyUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/** Structural view of session's Budget Control contract (no package dependency). */
export interface BudgetContract {
  check(request: ProxyRequest): { readonly allowed: true } | { readonly allowed: false }
  record(usage: ProxyUsage & Pick<ProxyRequest, 'runId' | 'jobId' | 'model'>): unknown
}

export type ProxyResult<R> =
  | { readonly status: 'refused'; readonly reason: 'budget' }
  | { readonly status: 'ok'; readonly response: R }

/**
 * The single path to the model: check the worst-case budget first and refuse
 * without forwarding on a block; after the response, record the actual usage.
 */
export async function guardedModelCall<R>(
  budget: BudgetContract,
  request: ProxyRequest,
  forward: () => Promise<{ response: R; usage: ProxyUsage }>,
): Promise<ProxyResult<R>> {
  if (!budget.check(request).allowed) return { status: 'refused', reason: 'budget' }
  const { response, usage } = await forward()
  budget.record({ runId: request.runId, jobId: request.jobId, model: request.model, ...usage })
  return { status: 'ok', response }
}
