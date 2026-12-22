import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, type Db, SqliteAuditSink } from '@learnn/storage-sqlite'

const dirs: string[] = []
const open: Db[] = []
const tmpDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-audit-'))
  dirs.push(dir)
  return join(dir, 'audit.db')
}
const track = (db: Db): Db => {
  open.push(db)
  return db
}

afterEach(() => {
  for (const db of open.splice(0)) if (db.open) db.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('SqliteAuditSink (r0-5)', () => {
  it('witness: a rejected-auth row survives closing and reopening the database', async () => {
    const file = tmpDb()
    const first = track(openDb(file))
    await new SqliteAuditSink(first).record({
      method: 'POST',
      path: '/mcp',
      outcome: 'rejected-auth',
    })
    first.close()
    const second = track(openDb(file))
    const rows = second.prepare('SELECT method, path, outcome FROM proxy_audit').all()
    expect(rows).toEqual([{ method: 'POST', path: '/mcp', outcome: 'rejected-auth' }])
  })

  it('witness: proxy_audit has no body column and a smuggled body is never stored', async () => {
    const db = track(openDb(':memory:'))
    const sink = new SqliteAuditSink(db)
    await sink.record({
      method: 'POST',
      path: '/mcp',
      outcome: 'ok',
      bytes: 12,
      body: 'secret-payload',
    } as never)
    const columns = db.prepare('PRAGMA table_info(proxy_audit)').all() as { name: string }[]
    expect(columns.map(c => c.name)).not.toContain('body')
    expect(JSON.stringify(db.prepare('SELECT * FROM proxy_audit').all())).not.toContain(
      'secret-payload',
    )
  })

  it('witness: bytes and every outcome are persisted in call order', async () => {
    const db = track(openDb(':memory:'))
    const sink = new SqliteAuditSink(db)
    await sink.record({ method: 'POST', path: '/a', outcome: 'ok', bytes: 7 })
    await sink.record({ method: 'GET', path: '/b', outcome: 'rejected-grant' })
    const rows = db
      .prepare('SELECT method, path, outcome, bytes FROM proxy_audit ORDER BY rowid')
      .all()
    expect(rows).toEqual([
      { method: 'POST', path: '/a', outcome: 'ok', bytes: 7 },
      { method: 'GET', path: '/b', outcome: 'rejected-grant', bytes: null },
    ])
  })

  it('witness: constructing a second sink on the same database keeps existing rows', async () => {
    const db = track(openDb(':memory:'))
    await new SqliteAuditSink(db).record({ method: 'POST', path: '/x', outcome: 'rejected-auth' })
    new SqliteAuditSink(db)
    expect(db.prepare('SELECT count(*) AS n FROM proxy_audit').get()).toEqual({ n: 1 })
  })

  it('witness: the package index exports SqliteAuditSink', async () => {
    const index = await import('@learnn/storage-sqlite')
    expect(typeof (index as Record<string, unknown>).SqliteAuditSink).toBe('function')
  })
})
