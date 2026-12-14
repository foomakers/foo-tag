import { describe, it, expect } from 'vitest'
import { InMemoryAuditSink } from './audit.js'

describe('InMemoryAuditSink (r0-5 control)', () => {
  it('control: keeps typed fields only', () => {
    const sink = new InMemoryAuditSink()
    sink.record({ method: 'POST', path: '/m', outcome: 'ok', body: 'x' } as never)
    expect(sink.records).toEqual([{ method: 'POST', path: '/m', outcome: 'ok' }])
  })
})
