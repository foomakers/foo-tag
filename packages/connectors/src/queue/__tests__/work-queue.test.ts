import { describe, it, expect } from 'vitest'
import { testTempDir } from '../../__tests__/temp-dir.js'
import { join } from 'node:path'
import { openDb, openTestDb, SqliteWorkQueue, runConnectorMigrations } from '@learnn/storage-sqlite'

describe('WorkQueue', () => {
  it('is FIFO per connector; an item stays queued until marked done', async () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const q = new SqliteWorkQueue(db)
    const a = await q.enqueue('github', 'a')
    await q.enqueue('github', 'b')
    await q.enqueue('linear', 'x')
    expect((await q.peek('github'))?.payload).toBe('a')
    expect((await q.peek('github'))?.payload).toBe('a') // peek keeps it: a failure never drops work
    expect(await q.depth('github')).toBe(2)
    await q.markDone(a)
    await q.markDone(a) // idempotent
    expect((await q.peek('github'))?.payload).toBe('b')
    expect(await q.depth('github')).toBe(1)
    expect(await q.depth('linear')).toBe(1)
  })

  it('blocked items leave the queue but are counted', async () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const q = new SqliteWorkQueue(db)
    await q.markBlocked(await q.enqueue('github', 'a'))
    expect(await q.depth('github')).toBe(0)
    expect(await q.blocked('github')).toBe(1)
  })

  it('queued work survives reopening the database (AC-5)', async () => {
    const path = join(testTempDir('wq-'), 'a.db')
    const first = openDb(path)
    try {
      runConnectorMigrations(first)
      await new SqliteWorkQueue(first).enqueue('github', 'job')
    } finally {
      first.close()
    }
    const second = openDb(path)
    try {
      runConnectorMigrations(second)
      expect(await new SqliteWorkQueue(second).peek('github')).toMatchObject({
        payload: 'job',
        status: 'queued',
      })
    } finally {
      second.close()
    }
  })
})
