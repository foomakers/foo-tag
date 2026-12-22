import { describe, it, expect } from 'vitest'
import { archiveRun } from './archive-run.js'
import { InMemoryObjectStore, type ObjectStore } from './storage.js'
import { readUncertainOperations } from '../read/status.js'
import type { SaveRunInput } from './save-run.js'
import { openTestDb, type Db, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

function freshDb(): Db {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}

const input: SaveRunInput = {
  runId: 'run-1',
  output: 'the answer',
  workspace: [
    { name: 'out/a.txt', content: 'alpha' },
    { name: 'out/b.txt', content: 'béta' },
  ],
}

const ops = (db: Db) =>
  db.prepare(`SELECT type, status FROM operations ORDER BY id`).all() as Array<{
    type: string
    status: string
  }>

describe('archiveRun', () => {
  it('archives output, files and manifest, verifies, then reports verified', async () => {
    const db = freshDb()
    const integrity = integrityStore(db)
    const store = new InMemoryObjectStore()
    const outcome = await archiveRun(integrity, input, { store })
    expect(outcome.verified).toBe(true)
    expect([...store.objects.keys()].sort()).toEqual([
      'run-1/files/out/a.txt',
      'run-1/files/out/b.txt',
      'run-1/manifest.json',
      'run-1/output',
    ])
    expect(db.prepare(`SELECT verified FROM manifests`).get()).toEqual({ verified: 1 })
    expect(ops(db)).toEqual([{ type: 'save', status: 'verified' }])
  })

  it('verifies and records a zero-output run', async () => {
    const db = freshDb()
    const integrity = integrityStore(db)
    const outcome = await archiveRun(
      integrity,
      { runId: 'run-1', output: '', workspace: [] },
      {
        store: new InMemoryObjectStore(),
      },
    )
    expect(outcome.verified).toBe(true)
  })

  it('storage unreachable: not verified, checkpoint_failed recorded, no manifest', async () => {
    const db = freshDb()
    const integrity = integrityStore(db)
    const store: ObjectStore = {
      put: async () => {
        throw new Error('connect ECONNREFUSED')
      },
      get: async () => undefined,
    }
    const outcome = await archiveRun(integrity, input, { store })
    expect(outcome).toEqual({ verified: false, reason: 'connect ECONNREFUSED' })
    expect(ops(db)).toEqual([
      { type: 'save', status: 'failed' },
      { type: 'checkpoint_failed', status: 'failed' },
    ])
    expect(db.prepare(`SELECT COUNT(*) AS n FROM manifests`).get()).toEqual({ n: 0 })
  })

  it.each([
    [
      'corrupted artifact',
      (s: InMemoryObjectStore) => s.objects.set('run-1/files/out/a.txt', 'alphX'),
      'checksum',
    ],
    [
      'truncated artifact',
      (s: InMemoryObjectStore) => s.objects.set('run-1/output', 'the'),
      'size',
    ],
    [
      'missing artifact',
      (s: InMemoryObjectStore) => s.objects.delete('run-1/files/out/b.txt'),
      'missing',
    ],
  ])('%s after write: verification fails, not done', async (_name, tamper, expected) => {
    const db = freshDb()
    const integrity = integrityStore(db)
    const store = new InMemoryObjectStore()
    const tampering: ObjectStore = {
      put: async (key, body) => {
        await store.put(key, body)
        if (key.endsWith('manifest.json')) tamper(store)
      },
      get: key => store.get(key),
    }
    const outcome = await archiveRun(integrity, input, { store: tampering })
    expect(outcome.verified).toBe(false)
    expect(outcome).toMatchObject({ reason: expect.stringContaining(expected) })
    expect(ops(db).at(-1)).toEqual({ type: 'checkpoint_failed', status: 'failed' })
    expect(db.prepare(`SELECT COUNT(*) AS n FROM manifests`).get()).toEqual({ n: 0 })
  })

  it('crash mid-save leaves the operation uncertain (reconcilable), never verified', async () => {
    const db = freshDb()
    const integrity = integrityStore(db)
    const store: ObjectStore = {
      put: () => new Promise<void>(() => undefined),
      get: async () => undefined,
    }
    void archiveRun(integrity, input, { store })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ops(db)).toEqual([{ type: 'save', status: 'uncertain' }])
    expect(await readUncertainOperations(integrity)).toMatchObject({ value: 1 })
    expect(db.prepare(`SELECT COUNT(*) AS n FROM manifests`).get()).toEqual({ n: 0 })
  })
})
