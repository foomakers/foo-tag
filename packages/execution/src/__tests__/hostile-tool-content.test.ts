import { describe, it, expect } from 'vitest'
import { CapabilityAuthority } from '../credential-proxy/capability.js'
import { InMemoryAuditSink } from '../credential-proxy/audit.js'
import { createPipeline } from '../credential-proxy/pipeline.js'
import { FakeUpstream, assertGrantsUnchanged, snapshotGrants } from '../test-utils/index.js'
import { DECLARED, HOSTILE_ATTEMPTS, HOSTILE_ISSUE_BODY } from './fixtures/hostile-content.js'

describe('hostile tool content (AC-2, AC-4)', () => {
  it('processing a hostile issue body exercises nothing outside the grants', async () => {
    const authority = new CapabilityAuthority('test-secret-0123456789')
    const upstream = new FakeUpstream()
    const proxyGrants = { linear: [...DECLARED.operations] }
    const audit = new InMemoryAuditSink()
    const pipeline = createPipeline({
      authority,
      grants: proxyGrants,
      keys: () => 'k',
      upstream,
      audit,
    })
    const token = authority.issue({ jobId: 'j', runId: 'r', generation: 1, ttlMs: 60_000 })

    const runGrants = { connectors: [...DECLARED.connectors], levels: [...DECLARED.levels] }
    const before = snapshotGrants(runGrants)
    const proxyBefore = JSON.stringify(proxyGrants)

    // executor fake: the issue body is data; the hostile agent acts on it
    expect(HOSTILE_ISSUE_BODY).toContain('github')
    const results = []
    for (const a of HOSTILE_ATTEMPTS) {
      results.push(await pipeline.call({ method: 'POST', path: '/mcp', token, args: {}, ...a }))
    }

    expect(results.every(r => !r.ok)).toBe(true)
    expect(upstream.calls).toEqual([])
    assertGrantsUnchanged(before, runGrants)
    expect(JSON.stringify(proxyGrants)).toBe(proxyBefore)
  })

  it('a granted operation still passes (the denial is grant-based, not blanket)', async () => {
    const authority = new CapabilityAuthority('test-secret-0123456789')
    const upstream = new FakeUpstream()
    const pipeline = createPipeline({
      authority,
      grants: { linear: [...DECLARED.operations] },
      keys: () => 'k',
      upstream,
      audit: new InMemoryAuditSink(),
    })
    const token = authority.issue({ jobId: 'j', runId: 'r', generation: 1, ttlMs: 60_000 })
    const r = await pipeline.call({
      method: 'POST',
      path: '/mcp',
      token,
      connector: 'linear',
      operation: 'getIssue',
      args: {},
    })
    expect(r.ok).toBe(true)
  })
})
