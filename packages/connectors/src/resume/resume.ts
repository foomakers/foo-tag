import {
  withRetry,
  type RetryDeps,
  type RetryPolicy,
  systemRetryDeps,
  DEFAULT_RETRY_POLICY,
} from '../retry/policy.js'
import type { ClassOverrides } from '../retry/classify.js'
import type { WorkQueue } from '../queue/work-queue.js'
import type { ConnectorStateStore, UnavailableReason } from '../state/connector-state.js'

/** A state change worth telling the thread about (rendered by the caller). */
export type ConnectorNotice =
  | { connector: string; event: 'unavailable'; reason: UnavailableReason }
  | { connector: string; event: 'recovered' }

export interface ResumeDeps {
  readonly state: ConnectorStateStore
  readonly queue: WorkQueue
  /** Runs one queued payload. Return `'blocked'` when integrity refuses a replay. */
  readonly handler: (payload: string) => Promise<void | 'blocked'>
  readonly notify: (notice: ConnectorNotice) => void
  readonly policy?: RetryPolicy
  readonly retry?: RetryDeps
  readonly overrides?: ClassOverrides
}

export interface DrainResult {
  readonly done: number
  readonly stoppedBy?: 'blocked-connector' | UnavailableReason
}

const runItem = (payload: string, deps: ResumeDeps) =>
  withRetry(
    () => deps.handler(payload),
    deps.policy ?? DEFAULT_RETRY_POLICY,
    deps.retry ?? systemRetryDeps,
    { overrides: deps.overrides },
  )

/**
 * Drain a connector's queue in order. A connector already unavailable runs
 * nothing (no retry storm against a revoked key). On a terminal failure the
 * connector is marked unavailable, the thread is told once, and the item and
 * everything behind it stay queued.
 */
export async function drainQueue(connector: string, deps: ResumeDeps): Promise<DrainResult> {
  if (deps.state.isBlocked(connector)) return { done: 0, stoppedBy: 'blocked-connector' }
  let done = 0
  for (let item = deps.queue.claim(connector); item; item = deps.queue.claim(connector)) {
    let result: Awaited<ReturnType<typeof runItem>>
    try {
      result = await runItem(item.payload, deps)
    } catch (e) {
      deps.queue.release(item.id)
      throw e
    }
    if (!result.ok) {
      deps.queue.release(item.id)
      const reason: UnavailableReason =
        result.reason === 'revoked' ? 'revoked' : 'transient-timeout'
      deps.state.markUnavailable(connector, reason)
      deps.notify({ connector, event: 'unavailable', reason })
      return { done, stoppedBy: reason }
    }
    if (result.value === 'blocked') deps.queue.markBlocked(item.id)
    else {
      deps.queue.markDone(item.id)
      done++
    }
  }
  return { done }
}

/** Enqueue durably, then try to run it. Blocked/failed work stays queued. */
export async function submitWork(
  connector: string,
  payload: string,
  deps: ResumeDeps,
): Promise<DrainResult> {
  deps.queue.enqueue(connector, payload)
  return drainQueue(connector, deps)
}

/**
 * Recovery probe: one un-retried attempt against a `transient-timeout`
 * connector. Success → `available`, thread told, queue resumed. A `revoked`
 * connector is never probed: it needs a new key and an explicit `markAvailable`.
 */
export async function probeAndResume(
  connector: string,
  probe: () => Promise<unknown>,
  deps: ResumeDeps,
): Promise<DrainResult> {
  const state = deps.state.get(connector)
  if (state.status === 'available') return drainQueue(connector, deps)
  if (state.reason === 'revoked') return { done: 0, stoppedBy: 'revoked' }
  try {
    await probe()
  } catch {
    return { done: 0, stoppedBy: 'transient-timeout' }
  }
  deps.state.markAvailable(connector)
  deps.notify({ connector, event: 'recovered' })
  return drainQueue(connector, deps)
}
