import { describe, it, expect } from 'vitest'
import { ConnectorError } from '../classify.js'
import { backoffDelay, withRetry, type RetryDeps, type RetryPolicy } from '../policy.js'

const policy: RetryPolicy = { baseMs: 100, factor: 2, maxAttempts: 4, maxDelayMs: 1000 }

function fakeDeps(random = 1 - Number.EPSILON, now = 0) {
  const sleeps: number[] = []
  const deps: RetryDeps = {
    sleep: async ms => void sleeps.push(ms),
    random: () => random,
    now: () => now,
  }
  return { deps, sleeps }
}

/** Fails with each given error in turn, then succeeds. */
function flaky(...errors: unknown[]) {
  let calls = 0
  return {
    fn: async () => {
      if (calls < errors.length) throw errors[calls++]
      calls++
      return 'ok'
    },
    calls: () => calls,
  }
}

describe('backoffDelay', () => {
  it('doubles per retry, capped at maxDelayMs, jitter within [cap/2, cap)', () => {
    expect(backoffDelay(policy, 1, 0)).toBe(50)
    expect(backoffDelay(policy, 1, 0.999999)).toBe(99)
    expect(backoffDelay(policy, 2, 0)).toBe(100)
    expect(backoffDelay(policy, 3, 0)).toBe(200)
    expect(backoffDelay(policy, 10, 0)).toBe(500)
  })
})

describe('withRetry', () => {
  it('returns the value on first success without sleeping', async () => {
    const { deps, sleeps } = fakeDeps()
    expect(await withRetry(async () => 7, policy, deps)).toEqual({
      ok: true,
      value: 7,
      attempts: 1,
    })
    expect(sleeps).toEqual([])
  })

  it('retries transient failures on the backoff schedule', async () => {
    const { deps, sleeps } = fakeDeps(0)
    const f = flaky(new ConnectorError(503), new ConnectorError(429), new Error('net'))
    expect(await withRetry(f.fn, policy, deps)).toEqual({ ok: true, value: 'ok', attempts: 4 })
    expect(sleeps).toEqual([50, 100, 200])
  })

  it('Retry-After takes precedence over backoff', async () => {
    const { deps, sleeps } = fakeDeps(0)
    const f = flaky(new ConnectorError(429, '2'))
    await withRetry(f.fn, { ...policy, maxDelayMs: 5000 }, deps)
    expect(sleeps).toEqual([2000])
  })

  it('malformed Retry-After falls back to backoff', async () => {
    const { deps, sleeps } = fakeDeps(0)
    await withRetry(flaky(new ConnectorError(503, 'soon')).fn, policy, deps)
    expect(sleeps).toEqual([50])
  })

  it('Retry-After beyond maxDelayMs ends as exhausted without waiting', async () => {
    const { deps, sleeps } = fakeDeps()
    const f = flaky(new ConnectorError(429, '3600'))
    const r = await withRetry(f.fn, policy, deps)
    expect(r).toMatchObject({ ok: false, reason: 'exhausted', attempts: 1 })
    expect(sleeps).toEqual([])
  })

  it('stops after maxAttempts with an exhausted terminal signal', async () => {
    const { deps, sleeps } = fakeDeps(0)
    const f = flaky(...Array(10).fill(new ConnectorError(503)))
    const r = await withRetry(f.fn, policy, deps)
    expect(r).toMatchObject({ ok: false, reason: 'exhausted', attempts: 4 })
    expect(f.calls()).toBe(4)
    expect(sleeps).toHaveLength(3)
  })

  it('401/403 fail fast: one call, no sleep', async () => {
    for (const status of [401, 403]) {
      const { deps, sleeps } = fakeDeps()
      const f = flaky(...Array(10).fill(new ConnectorError(status)))
      expect(await withRetry(f.fn, policy, deps)).toMatchObject({
        ok: false,
        reason: 'revoked',
        attempts: 1,
      })
      expect(f.calls()).toBe(1)
      expect(sleeps).toEqual([])
    }
  })

  it('override makes a 401 retryable', async () => {
    const { deps } = fakeDeps(0)
    const r = await withRetry(flaky(new ConnectorError(401)).fn, policy, deps, {
      overrides: { 401: 'transient' },
    })
    expect(r).toMatchObject({ ok: true, attempts: 2 })
  })
})
