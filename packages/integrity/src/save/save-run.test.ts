import { describe, it, expect } from 'vitest'
import { saveRun, type SaveRunInput } from './save-run.js'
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
    { name: 'out/b.txt', content: 'beta' },
  ],
}

function operations(db: Db): Array<{ status: string; type: string }> {
  return db
    .prepare(`SELECT type, status FROM operations WHERE run_id = ? ORDER BY id`)
    .all('run-1') as Array<{ status: string; type: string }>
}

describe('saveRun', () => {
  it('saves with a verified manifest and records a verified operations row (AC-3)', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const outcome = await saveRun(store, input)
    expect(outcome.verified).toBe(true)
    const manifest = db.prepare(`SELECT verified FROM manifests WHERE run_id = ?`).get('run-1') as {
      verified: number
    }
    expect(manifest.verified).toBe(1)
    expect(operations(db)).toEqual([{ type: 'save', status: 'verified' }])
    db.close()
  })

  it('records a failed operations row and reports not-verified when persistence fails (AC-4)', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const outcome = await saveRun(store, input, {
      persist: () => {
        throw new Error('disk full')
      },
    })
    expect(outcome).toEqual({ verified: false, reason: 'disk full' })
    expect(operations(db)).toEqual([{ type: 'save', status: 'failed' }])
    const manifests = db
      .prepare(`SELECT COUNT(*) AS n FROM manifests WHERE run_id = ?`)
      .get('run-1') as { n: number }
    expect(manifests.n).toBe(0)
    db.close()
  })
})
