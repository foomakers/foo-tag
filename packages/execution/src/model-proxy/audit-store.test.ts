import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { ProxyAuditStore } from './audit-store.js'

it('appends only call metadata and keeps earlier rows across migration', () => {
  const db = new Database(':memory:')
  try {
    const store = new ProxyAuditStore(db)
    const row = {
      job: 'j',
      run: 'r',
      generation: 1,
      method: 'POST',
      path: '/v1/messages',
      outcome: 'forward',
      bytes: 42,
      timestamp: 123,
    } as const
    store.append({ ...row, body: 'private prompt', response: 'private output' } as typeof row)
    expect(new ProxyAuditStore(db).rows()).toEqual([row])
    expect(db.prepare('SELECT * FROM model_proxy_audit').all()).toEqual([{ id: 1, ...row }])
  } finally {
    db.close()
  }
})
