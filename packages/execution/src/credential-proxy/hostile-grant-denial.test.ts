import { describe, it, expect } from 'vitest'
import { CapabilityAuthority } from './capability.js'
import { SqliteAuditSink } from './audit-sqlite.js'
import { createPipeline } from './pipeline.js'
import { FakeUpstream } from '../test-utils/index.js'
import { DECLARED, HOSTILE_ATTEMPTS } from '../__tests__/fixtures/hostile-content.js'
import { openDb } from '@learnn/storage-sqlite'

describe('credential proxy: out-of-grant denial is fail-closed and recorded (AC-2, AC-3)', () => {
  it.each(HOSTILE_ATTEMPTS)(
    'denies $connector.$operation, never touches key or upstream, audits it',
    async a => {
      const authority = new CapabilityAuthority('test-secret-0123456789')
      const db = openDb(':memory:')
      const upstream = new FakeUpstream()
      let keyReads = 0
      const pipeline = createPipeline({
        authority,
        grants: { linear: [...DECLARED.operations] },
        keys: () => (++keyReads, 'k'),
        upstream,
        audit: new SqliteAuditSink(db),
      })
      const token = authority.issue({ jobId: 'j', runId: 'r', generation: 1, ttlMs: 60_000 })

      const res = await pipeline.call({ method: 'POST', path: '/mcp', token, args: {}, ...a })

      expect(res).toEqual({ ok: false, reason: 'not-granted' })
      expect(upstream.calls).toEqual([])
      expect(keyReads).toBe(0)
      expect(db.prepare('SELECT outcome FROM proxy_audit').all()).toEqual([
        { outcome: 'rejected-grant' },
      ])
      db.close()
    },
  )
})
