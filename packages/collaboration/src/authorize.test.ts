import { describe, expect, it } from 'vitest'
import { authorize, isAdmin } from './index.js'
import { openTestDb, runAllowlistMigration, SqliteAllowlistStore } from '@learnn/storage-sqlite'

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
  ] as const)('checks grants for %s / %s', async (channel, user, allowed, admin) => {
    const store = setup()
    await store.add('C1', 'U1', 'allowlist')
    await store.add('C1', 'U2', 'admin')
    await store.add('C1', 'U3', 'allowlist')
    await store.add('C1', 'U3', 'admin')
    await store.add('C2', 'U1', 'admin')

    expect(await authorize(store, channel, user)).toBe(allowed)
    expect(await isAdmin(store, channel, user)).toBe(admin)
  })

  it('applies revocation on the next decision', async () => {
    const store = setup()
    await store.add('C1', 'U1', 'admin')
    expect(await isAdmin(store, 'C1', 'U1')).toBe(true)
    expect(await authorize(store, 'C1', 'U1')).toBe(true)
    await store.remove('C1', 'U1', 'admin')
    expect(await isAdmin(store, 'C1', 'U1')).toBe(false)
    expect(await authorize(store, 'C1', 'U1')).toBe(false)
  })

  it('reads the store once per decision', async () => {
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

    expect(await authorize(store, 'C1', 'U1')).toBe(true)
    expect(reads).toEqual(['isAllowed'])
    expect(await isAdmin(store, 'C1', 'U1')).toBe(false)
    expect(reads).toEqual(['isAllowed', 'isAdmin'])
  })
})
