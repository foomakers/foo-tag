import { describe, expect, it, onTestFinished } from 'vitest'
import type { GrantChange } from '@learnn/shared'
import { authorize, isAdmin } from './index.js'
import {
  openTestDb,
  runAllowlistMigration,
  SqliteAllowlistStore,
  type Db,
} from '@learnn/storage-sqlite'

const manageGrant = (db: Db, change: GrantChange) =>
  new SqliteAllowlistStore(db).manageGrant(change)

async function setup() {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  runAllowlistMigration(db)
  const store = new SqliteAllowlistStore(db)
  await store.add('C1', 'U1', 'admin')
  await store.add('C1', 'U2', 'allowlist')
  return { db, store }
}

describe('channel grant management', () => {
  it.each(['allowlist', 'admin'] as const)('lets an admin add and remove %s', async grant => {
    const { db, store } = await setup()
    const change = { channelId: 'C1', operatorId: 'U1', targetId: 'U3', grant }

    expect(await manageGrant(db, { ...change, action: 'add' })).toBe('applied')
    expect(await authorize(store, 'C1', 'U3')).toBe(true)
    expect(await isAdmin(store, 'C1', 'U3')).toBe(grant === 'admin')
    expect(await authorize(store, 'C2', 'U3')).toBe(false)

    expect(await manageGrant(db, { ...change, action: 'remove' })).toBe('applied')
    expect(await authorize(store, 'C1', 'U3')).toBe(false)
  })

  it.each([
    ['add', 'allowlist', 'U3'],
    ['add', 'admin', 'U2'],
    ['remove', 'allowlist', 'U2'],
    ['remove', 'admin', 'U1'],
  ] as const)(
    'refuses an allowlisted user trying to %s %s for %s',
    async (action, grant, targetId) => {
      const { db, store } = await setup()
      const before = await store.list('C1')
      const change = { channelId: 'C1', operatorId: 'U2', targetId, action, grant }

      expect(await manageGrant(db, change)).toBe('admin-required')
      expect(await store.list('C1')).toEqual(before)
      expect(await authorize(store, 'C1', 'U2')).toBe(true)
    },
  )

  it('refuses an admin of another channel', async () => {
    const { db, store } = await setup()
    const change = {
      channelId: 'C2',
      operatorId: 'U1',
      targetId: 'U3',
      action: 'add',
      grant: 'admin',
    } as const

    expect(await manageGrant(db, change)).toBe('admin-required')
    expect(await store.list('C2')).toEqual([])
  })

  it('rechecks the operator after demotion while preserving explicit access', async () => {
    const { db, store } = await setup()
    await store.add('C1', 'U2', 'admin')
    const change = {
      channelId: 'C1',
      operatorId: 'U2',
      targetId: 'U3',
      grant: 'allowlist',
    } as const
    expect(await manageGrant(db, { ...change, action: 'add' })).toBe('applied')
    await store.remove('C1', 'U2', 'admin')

    expect(await manageGrant(db, { ...change, action: 'remove' })).toBe('admin-required')
    expect(await authorize(store, 'C1', 'U3')).toBe(true)
    expect(await authorize(store, 'C1', 'U2')).toBe(true)
  })
})
