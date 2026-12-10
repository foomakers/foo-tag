import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '@learnn/shared'
import { openTestDb } from '@learnn/shared/test-utils'
import { runConnectorMigrations } from '../../state/connector-state.js'
import { WorkQueue } from '../work-queue.js'

describe('WorkQueue', () => {
  it('is FIFO per connector; an item stays queued until marked done', () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const q = new WorkQueue(db)
    const a = q.enqueue('github', 'a')
    q.enqueue('github', 'b')
    q.enqueue('linear', 'x')
    expect(q.peek('github')?.payload).toBe('a')
    expect(q.peek('github')?.payload).toBe('a') // peek keeps it: a failure never drops work
    expect(q.depth('github')).toBe(2)
    q.markDone(a)
    q.markDone(a) // idempotent
    expect(q.peek('github')?.payload).toBe('b')
    expect(q.depth('github')).toBe(1)
    expect(q.depth('linear')).toBe(1)
  })

  it('blocked items leave the queue but are counted', () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const q = new WorkQueue(db)
    q.markBlocked(q.enqueue('github', 'a'))
    expect(q.depth('github')).toBe(0)
    expect(q.blocked('github')).toBe(1)
  })

  it('queued work survives reopening the database (AC-5)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'wq-')), 'a.db')
    const first = openDb(path)
    runConnectorMigrations(first)
    new WorkQueue(first).enqueue('github', 'job')
    first.close()
    const second = openDb(path)
    runConnectorMigrations(second)
    expect(new WorkQueue(second).peek('github')).toMatchObject({ payload: 'job', status: 'queued' })
    second.close()
  })
})
