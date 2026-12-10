import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '@learnn/shared'
import { openTestDb } from '@learnn/shared/test-utils'
import { ConnectorStateStore, runConnectorMigrations } from '../connector-state.js'

describe('ConnectorStateStore', () => {
  it('unknown connectors are available and unblocked', () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const s = new ConnectorStateStore(db)
    expect(s.get('linear')).toMatchObject({ status: 'available' })
    expect(s.isBlocked('linear')).toBe(false)
  })

  it('transitions keep the reason; recovery clears it', () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const s = new ConnectorStateStore(db)
    s.markUnavailable('github', 'revoked')
    expect(s.get('github')).toMatchObject({ status: 'unavailable', reason: 'revoked' })
    expect(s.isBlocked('github')).toBe(true)
    s.markUnavailable('github', 'transient-timeout')
    expect(s.get('github').reason).toBe('transient-timeout')
    s.markAvailable('github')
    expect(s.get('github').reason).toBeUndefined()
    expect(s.isBlocked('github')).toBe(false)
  })

  it('connectors are independent', () => {
    const db = openTestDb()
    runConnectorMigrations(db)
    const s = new ConnectorStateStore(db)
    s.markUnavailable('github', 'revoked')
    expect(s.isBlocked('linear')).toBe(false)
    expect(s.list().map(x => x.connector)).toEqual(['github'])
  })

  it('state survives reopening the database (AC-5)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cs-')), 'a.db')
    const first = openDb(path)
    runConnectorMigrations(first)
    new ConnectorStateStore(first).markUnavailable('github', 'revoked')
    first.close()
    const second = openDb(path)
    runConnectorMigrations(second)
    expect(new ConnectorStateStore(second).get('github')).toMatchObject({
      status: 'unavailable',
      reason: 'revoked',
    })
    second.close()
  })
})
