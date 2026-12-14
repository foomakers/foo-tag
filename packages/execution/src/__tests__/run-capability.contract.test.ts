import { describe, it, expect } from 'vitest'
import { revokeRun } from '../run-capability.js'
import { InMemoryRunCapabilityStore } from '../test-utils/index.js'

function store(): InMemoryRunCapabilityStore {
  const s = new InMemoryRunCapabilityStore()
  s.issue({ runId: 'run-1', jobId: 'job-1', generation: 1, token: 't', expiresAt: 0 }, [
    'github:write',
    'slack:post',
  ])
  return s
}

describe('revokeRun (execution contract, T-1)', () => {
  it('revokes the capability/token and grants, and reports success', async () => {
    const s = store()
    const outcome = await revokeRun('run-1', s)
    expect(outcome.revoked).toBe(true)
    expect(outcome.runId).toBe('run-1')
    expect(s.grantsFor('run-1')).toEqual([])
  })

  it('leaves no valid capability — no post-revoke action is possible', async () => {
    const s = store()
    await revokeRun('run-1', s)
    expect(await s.isCapabilityValid('run-1')).toBe(false)
  })

  it('is fail-closed: a failed capability revocation never reports success', async () => {
    const s = store()
    s.failRevocation('run-1')
    const outcome = await revokeRun('run-1', s)
    expect(outcome.revoked).toBe(false)
    expect(outcome.reason).toBeDefined()
    // the still-valid capability must keep the stop from being acknowledged
    expect(await s.isCapabilityValid('run-1')).toBe(true)
  })

  it('is idempotent and safe when no run / capability is active', async () => {
    const s = store()
    const first = await revokeRun('run-1', s)
    const second = await revokeRun('run-1', s)
    expect(first.revoked).toBe(true)
    expect(second.revoked).toBe(true)
    // an unknown run (no issued capability, e.g. stop before a run is active)
    const unknown = await revokeRun('never-issued', s)
    expect(unknown.revoked).toBe(true)
  })
})
