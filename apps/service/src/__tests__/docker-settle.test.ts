import { describe, expect, it } from 'vitest'
import { hasVerifiedManifest, InMemoryObjectStore } from '@learnn/integrity'
import { archiveOutput, objectStoreFromEnv } from '../sandbox-result.js'
import {
  openTestDb,
  runIntegrityMigrations,
  integrityStore,
  sqlitePorts,
} from '@learnn/storage-sqlite'

/** docker-pi `settle` (#34 → #33): the workspace goes only after this save verifies. */
describe('archiveOutput (docker-pi settleWorkspace saver)', () => {
  it('verifies the archived output', async () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    expect(
      await archiveOutput(sqlitePorts(db).integrity, new InMemoryObjectStore())('job-1', 'out'),
    ).toMatchObject({
      verified: true,
    })
    expect(await hasVerifiedManifest(integrityStore(db), 'job-1')).toBe(true)
  })

  it('is unverified without object storage, so the workspace is kept', async () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    expect(
      await archiveOutput(sqlitePorts(db).integrity, objectStoreFromEnv({}))('job-2', 'out'),
    ).toMatchObject({
      verified: false,
    })
  })
})
