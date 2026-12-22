import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeReplica, verifySqliteDatabase } from '@learnn/storage-sqlite'
import { readReplicaAgeMs, restoreFromReplica, selectReplicaPoint } from './replica.js'
import { openExistingDb } from '@learnn/storage-sqlite'

const at = (iso: string) => new Date(iso)
const p = (id: string, iso: string) => ({ id, at: at(iso) })
const target = () => join(mkdtempSync(join(tmpdir(), 'restore-')), 'app.db')

describe('selectReplicaPoint', () => {
  it('picks the newest point', async () => {
    const pts = [
      p('a', '2026-01-01T00:00:00Z'),
      p('c', '2026-01-03T00:00:00Z'),
      p('b', '2026-01-02T00:00:00Z'),
    ]
    expect(selectReplicaPoint(pts)?.id).toBe('c')
  })
  it('ignores points with an invalid timestamp', async () => {
    const pts = [p('ok', '2026-01-01T00:00:00Z'), { id: 'bad', at: new Date('nope') }]
    expect(selectReplicaPoint(pts)?.id).toBe('ok')
  })
  it('undefined when there is no point', async () => {
    expect(selectReplicaPoint([])).toBeUndefined()
  })
})

describe('readReplicaAgeMs', () => {
  const now = at('2026-01-01T01:00:00Z')
  it('age of the newest point', async () => {
    const port = new FakeReplica({
      points: [p('a', '2026-01-01T00:00:00Z'), p('b', '2026-01-01T00:30:00Z')],
    })
    expect(await readReplicaAgeMs(port, now)).toEqual({ available: true, value: 30 * 60000 })
  })
  it('null when the replica is empty', async () => {
    expect(await readReplicaAgeMs(new FakeReplica({ points: [] }), now)).toEqual({
      available: true,
      value: null,
    })
  })
  it('unavailable (not thrown) when storage is unreachable', async () => {
    const port = new FakeReplica({ points: [], listError: new Error('ECONNREFUSED') })
    expect(await readReplicaAgeMs(port, now)).toEqual({ available: false })
  })
})

describe('restoreFromReplica', () => {
  const clock =
    (...ticks: number[]) =>
    () =>
      ticks.shift() ?? 0

  it('restores the latest point, verifies it and reports elapsed time', async () => {
    const path = target()
    const port = new FakeReplica({
      points: [p('old', '2026-01-01T00:00:00Z'), p('new', '2026-01-02T00:00:00Z')],
      rows: ['hello'],
    })
    const out = await restoreFromReplica(
      { port, verifyDatabase: verifySqliteDatabase, now: clock(1000, 4500) },
      path,
    )
    expect(out).toMatchObject({ restored: true, point: { id: 'new' }, elapsedMs: 3500 })
    expect(port.fetched).toEqual(['new'])
    const db = openExistingDb(path)
    expect(db.prepare('SELECT v FROM t').all()).toEqual([{ v: 'hello' }])
    db.close()
    expect(existsSync(`${path}.restoring`)).toBe(false)
  })

  it('fails when the replica has no point; no database is created', async () => {
    const path = target()
    const out = await restoreFromReplica(
      { port: new FakeReplica({ points: [] }), verifyDatabase: verifySqliteDatabase },
      path,
    )
    expect(out).toEqual({ restored: false, reason: 'no replica point available' })
    expect(existsSync(path)).toBe(false)
  })

  it('refuses a non-empty host and leaves the existing database untouched', async () => {
    const path = target()
    writeFileSync(path, 'existing')
    const port = new FakeReplica({ points: [p('a', '2026-01-01T00:00:00Z')] })
    const out = await restoreFromReplica({ port, verifyDatabase: verifySqliteDatabase }, path)
    expect(out).toMatchObject({
      restored: false,
      reason: expect.stringContaining('already exists'),
    })
    expect(port.fetched).toEqual([])
  })

  it('crash mid-fetch leaves no database at the target and no partial file', async () => {
    const path = target()
    const port = new FakeReplica({ points: [p('a', '2026-01-01T00:00:00Z')], crashMidFetch: true })
    const out = await restoreFromReplica({ port, verifyDatabase: verifySqliteDatabase }, path)
    expect(out).toMatchObject({
      restored: false,
      reason: expect.stringContaining('connection reset'),
    })
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.restoring`)).toBe(false)
  })

  it('a corrupt replica is rejected before it reaches the target', async () => {
    const path = target()
    const port = new FakeReplica({ points: [p('a', '2026-01-01T00:00:00Z')], corrupt: true })
    const out = await restoreFromReplica({ port, verifyDatabase: verifySqliteDatabase }, path)
    expect(out).toMatchObject({ restored: false, reason: expect.stringContaining('verification') })
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.restoring`)).toBe(false)
  })

  it('a partial file left by an earlier crash is discarded on retry', async () => {
    const path = target()
    writeFileSync(`${path}.restoring`, 'stale partial')
    const port = new FakeReplica({ points: [p('a', '2026-01-01T00:00:00Z')], rows: ['x'] })
    expect(
      await restoreFromReplica({ port, verifyDatabase: verifySqliteDatabase }, path),
    ).toMatchObject({ restored: true })
  })

  it('unreachable storage is a failed outcome, not a throw', async () => {
    const port = new FakeReplica({ points: [], listError: new Error('ECONNREFUSED') })
    const out = await restoreFromReplica({ port, verifyDatabase: verifySqliteDatabase }, target())
    expect(out).toMatchObject({ restored: false, reason: expect.stringContaining('ECONNREFUSED') })
  })
})
