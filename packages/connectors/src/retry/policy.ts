import { classifyFailure, type ClassOverrides } from './classify.js'
import { parseRetryAfter } from './retry-after.js'

export interface RetryPolicy {
  readonly baseMs: number
  readonly factor: number
  /** Total calls, first one included. */
  readonly maxAttempts: number
  readonly maxDelayMs: number
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  baseMs: 500,
  factor: 2,
  maxAttempts: 5,
  maxDelayMs: 30_000,
}

/** Injectable effects so schedules are deterministic in tests. */
export interface RetryDeps {
  sleep(ms: number): Promise<void>
  /** Uniform in [0, 1). */
  random(): number
  now(): number
}

export const systemRetryDeps: RetryDeps = {
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  random: Math.random,
  now: Date.now,
}

export type RetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; reason: 'revoked' | 'exhausted'; attempts: number; error: unknown }

/** Exponential backoff with equal jitter: delay ∈ [cap/2, cap), cap = min(maxDelay, base·factor^(n-1)). */
export function backoffDelay(policy: RetryPolicy, retry: number, random: number): number {
  const cap = Math.min(policy.maxDelayMs, policy.baseMs * policy.factor ** (retry - 1))
  return Math.floor(cap * (0.5 + 0.5 * random))
}

const askedDelay = (error: unknown, deps: RetryDeps): number | undefined =>
  parseRetryAfter((error as { retryAfter?: string | null } | null)?.retryAfter, deps.now())

function stopReason(
  error: unknown,
  attempt: { n: number; askedMs: number | undefined },
  policy: RetryPolicy,
  opts: WithRetryOptions,
): 'revoked' | 'exhausted' | undefined {
  if (classifyFailure(error, opts.overrides) === 'revoked') return 'revoked'
  return attempt.n >= policy.maxAttempts || (attempt.askedMs ?? 0) > policy.maxDelayMs
    ? 'exhausted'
    : undefined
}

export interface WithRetryOptions {
  readonly overrides?: ClassOverrides | undefined
}

/**
 * Run `fn`, retrying transient failures. `revoked` stops at once (no retry
 * storm); a `Retry-After` takes precedence over the computed backoff, and one
 * beyond `maxDelayMs` ends the run as `exhausted` instead of waiting. Never
 * loops forever: the terminal result tells the caller to keep the work queued.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  deps: RetryDeps = systemRetryDeps,
  opts: WithRetryOptions = {},
): Promise<RetryResult<T>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return { ok: true, value: await fn(), attempts: attempt }
    } catch (error) {
      const asked = askedDelay(error, deps)
      const stop = stopReason(error, { n: attempt, askedMs: asked }, policy, opts)
      if (stop) return { ok: false, reason: stop, attempts: attempt, error }
      await deps.sleep(asked ?? backoffDelay(policy, attempt, deps.random()))
    }
  }
}
