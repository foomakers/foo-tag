import { describe, expect, it, onTestFinished } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import {
  authorize,
  isAdmin,
  manageGrant,
  runAllowlistMigration,
  SqliteAllowlistStore,
} from './index.js'

function setup() {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  runAllowlistMigration(db)
  const store = new SqliteAllowlistStore(db)
  store.add('C1', 'U1', 'admin')
  store.add('C1', 'U2', 'allowlist')
  return { db, store }
}

describe('channel grant management', () => {
  it.each(['allowlist', 'admin'] as const)('lets an admin add and remove %s', grant => {
    const { db, store } = setup()
    const change = { channelId: 'C1', operatorId: 'U1', targetId: 'U3', grant }

    expect(manageGrant(db, { ...change, action: 'add' })).toBe('applied')
    expect(authorize(store, 'C1', 'U3')).toBe(true)
    expect(isAdmin(store, 'C1', 'U3')).toBe(grant === 'admin')
    expect(authorize(store, 'C2', 'U3')).toBe(false)

    expect(manageGrant(db, { ...change, action: 'remove' })).toBe('applied')
    expect(authorize(store, 'C1', 'U3')).toBe(false)
  })

  it.each([
    ['add', 'allowlist', 'U3'],
    ['add', 'admin', 'U2'],
    ['remove', 'allowlist', 'U2'],
    ['remove', 'admin', 'U1'],
  ] as const)('refuses an allowlisted user trying to %s %s for %s', (action, grant, targetId) => {
    const { db, store } = setup()
    const before = store.list('C1')
    const change = { channelId: 'C1', operatorId: 'U2', targetId, action, grant }

    expect(manageGrant(db, change)).toBe('admin-required')
    expect(store.list('C1')).toEqual(before)
    expect(authorize(store, 'C1', 'U2')).toBe(true)
  })

  it('refuses an admin of another channel', () => {
    const { db, store } = setup()
    const change = {
      channelId: 'C2',
      operatorId: 'U1',
      targetId: 'U3',
      action: 'add',
      grant: 'admin',
    } as const

    expect(manageGrant(db, change)).toBe('admin-required')
    expect(store.list('C2')).toEqual([])
  })

  it('rechecks the operator after demotion while preserving explicit access', () => {
    const { db, store } = setup()
    store.add('C1', 'U2', 'admin')
    const change = {
      channelId: 'C1',
      operatorId: 'U2',
      targetId: 'U3',
      grant: 'allowlist',
    } as const
    expect(manageGrant(db, { ...change, action: 'add' })).toBe('applied')
    store.remove('C1', 'U2', 'admin')

    expect(manageGrant(db, { ...change, action: 'remove' })).toBe('admin-required')
    expect(authorize(store, 'C1', 'U3')).toBe(true)
    expect(authorize(store, 'C1', 'U2')).toBe(true)
  })
})
