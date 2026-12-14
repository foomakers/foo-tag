import { describe, it, expect } from 'vitest'
import { CapabilityAuthority } from './capability.js'
import { InMemoryAuditSink } from './audit.js'
import { createPipeline } from './pipeline.js'
import { FakeUpstream } from '../test-utils/index.js'

describe('pipeline fail-closed: granted connector without a configured key', () => {
  it('witness: no key => upstream not called, rejected-no-key audited, unavailable', async () => {
    const authority = new CapabilityAuthority('test-secret-0123456789', Date.now)
    const audit = new InMemoryAuditSink()
    const upstream = new FakeUpstream()
    const pipeline = createPipeline({
      authority,
      grants: { github: ['x'] },
      keys: () => undefined,
      upstream,
      audit,
    })
    const token = authority.issue({ jobId: 'j1', runId: 'r1', generation: 1, ttlMs: 60_000 })
    const res = await pipeline.call({
      method: 'POST',
      path: '/mcp',
      token,
      connector: 'github',
      operation: 'x',
      args: {},
    })
    expect(res).toEqual({ ok: false, reason: 'unavailable' })
    expect(upstream.calls).toEqual([])
    expect(audit.records.map(r => r.outcome)).toEqual(['rejected-no-key'])
  })
})
