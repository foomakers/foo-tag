import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openDb,
  openTestDb,
  SqliteConnectorState,
  runConnectorMigrations,
} from '@learnn/storage-sqlite'

describe('ConnectorStateStore', () => {
  it('unknown connectors are available and unblocked', async () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const s = new SqliteConnectorState(db)
    expect(await s.get('linear')).toMatchObject({ status: 'available' })
    expect(await s.isBlocked('linear')).toBe(false)
  })

  it('transitions keep the reason; recovery clears it', async () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const s = new SqliteConnectorState(db)
    await s.markUnavailable('github', 'revoked')
    expect(await s.get('github')).toMatchObject({ status: 'unavailable', reason: 'revoked' })
    expect(await s.isBlocked('github')).toBe(true)
    await s.markUnavailable('github', 'transient-timeout')
    expect((await s.get('github')).reason).toBe('transient-timeout')
    await s.markAvailable('github')
    expect((await s.get('github')).reason).toBeUndefined()
    expect(await s.isBlocked('github')).toBe(false)
  })

  it('connectors are independent', async () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const s = new SqliteConnectorState(db)
    await s.markUnavailable('github', 'revoked')
    expect(await s.isBlocked('linear')).toBe(false)
    expect((await s.list()).map(x => x.connector)).toEqual(['github'])
  })

  it('state survives reopening the database (AC-5)', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cs-')), 'a.db')
    const first = openDb(path)
    runConnectorMigrations(first)
    await new SqliteConnectorState(first).markUnavailable('github', 'revoked')
    first.close()
    const second = openDb(path)
    runConnectorMigrations(second)
    expect(await new SqliteConnectorState(second).get('github')).toMatchObject({
      status: 'unavailable',
      reason: 'revoked',
    })
    second.close()
  })
})
