import { describe, expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { authorize, isAdmin, runAllowlistMigration, SqliteAllowlistStore } from './index.js'

function setup() {
  const db = openTestDb()
  runAllowlistMigration(db)
  return new SqliteAllowlistStore(db)
}

describe('channel authorization', () => {
  it.each([
    ['C1', 'U1', true, false],
    ['C1', 'U2', true, true],
    ['C1', 'U3', true, true],
    ['C1', 'U4', false, false],
    ['C2', 'U1', true, true],
    ['C2', 'U2', false, false],
    ['C3', 'U1', false, false],
  ] as const)('checks grants for %s / %s', (channel, user, allowed, admin) => {
    const store = setup()
    store.add('C1', 'U1', 'allowlist')
    store.add('C1', 'U2', 'admin')
    store.add('C1', 'U3', 'allowlist')
    store.add('C1', 'U3', 'admin')
    store.add('C2', 'U1', 'admin')

    expect(authorize(store, channel, user)).toBe(allowed)
    expect(isAdmin(store, channel, user)).toBe(admin)
  })

  it('applies revocation on the next decision', () => {
    const store = setup()
    store.add('C1', 'U1', 'admin')
    expect(isAdmin(store, 'C1', 'U1')).toBe(true)
    expect(authorize(store, 'C1', 'U1')).toBe(true)
    store.remove('C1', 'U1', 'admin')
    expect(isAdmin(store, 'C1', 'U1')).toBe(false)
    expect(authorize(store, 'C1', 'U1')).toBe(false)
  })

  it('reads the store once per decision', () => {
    const reads: string[] = []
    const store = {
      isAllowed() {
        reads.push('isAllowed')
        return true
      },
      isAdmin() {
        reads.push('isAdmin')
        return false
      },
    }

    expect(authorize(store, 'C1', 'U1')).toBe(true)
    expect(reads).toEqual(['isAllowed'])
    expect(isAdmin(store, 'C1', 'U1')).toBe(false)
    expect(reads).toEqual(['isAllowed', 'isAdmin'])
  })
})
