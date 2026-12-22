import { describe, expect, it } from 'vitest'
import { openTestDb, runAllowlistMigration, SqliteAllowlistStore } from '@learnn/storage-sqlite'

function setup() {
  const db = openTestDb()
  runAllowlistMigration(db)
  return { db, store: new SqliteAllowlistStore(db) }
}

describe('channel allowlist', () => {
  it('seeds each channel once and never restores revoked grants on restart', async () => {
    const { db, store } = setup()
    const config = { channelId: 'C1', allowlist: ['U1', 'U2'], admins: ['U2', 'W3'] }
    await store.seedFromConfig(config)
    expect(await store.isAllowed('C1', 'U1')).toBe(true)
    expect(await store.isAdmin('C1', 'U2')).toBe(true)
    expect(await store.isAdmin('C1', 'W3')).toBe(true)
    await store.remove('C1', 'U2', 'admin')
    expect(await store.isAllowed('C1', 'U2')).toBe(true)
    await store.remove('C1', 'U2', 'allowlist')
    await store.remove('C1', 'U1', 'allowlist')
    await store.remove('C1', 'W3', 'admin')

    runAllowlistMigration(db)
    const reopened = new SqliteAllowlistStore(db)
    await reopened.seedFromConfig({ ...config, admins: ['W3', 'U4'] })
    expect(await reopened.list('C1')).toEqual([])
    await reopened.seedFromConfig({ ...config, channelId: 'C2' })
    expect(await reopened.isAdmin('C2', 'W3')).toBe(true)
  })

  it('leaves existing roles intact and allows bootstrap after an empty configuration', async () => {
    const { store } = setup()
    await store.seedFromConfig({ channelId: 'C1', allowlist: [], admins: [] })
    expect(await store.list('C1')).toEqual([])
    await store.add('C1', 'U1', 'allowlist')
    await store.seedFromConfig({ channelId: 'C1', allowlist: [], admins: ['U1', 'U2'] })
    expect(await store.isAdmin('C1', 'U1')).toBe(false)
    expect(await store.isAdmin('C1', 'U2')).toBe(true)
  })

  it('keeps one entry per channel and Slack ID across migrations', async () => {
    const { db, store } = setup()
    await store.add('C1', 'U1', 'allowlist')
    await store.add('C1', 'U1', 'allowlist')
    await store.add('C2', 'U1', 'admin')
    runAllowlistMigration(db)

    const reopened = new SqliteAllowlistStore(db)
    expect(await reopened.list('C1')).toEqual([{ slackUserId: 'U1', isAdmin: false }])
    expect(await reopened.list('C2')).toEqual([{ slackUserId: 'U1', isAdmin: true }])
    expect(await reopened.isAllowed('C1', 'U1')).toBe(true)
    expect(await reopened.isAdmin('C1', 'U1')).toBe(false)
    expect(await reopened.isAllowed('C1', 'U2')).toBe(false)
    expect(await reopened.isAdmin('C1', 'U2')).toBe(false)
    await reopened.remove('C1', 'U1', 'allowlist')
    expect(await store.list('C1')).toEqual([])
    expect(await store.isAllowed('C1', 'U1')).toBe(false)
    expect(await store.isAdmin('C2', 'U1')).toBe(true)
  })

  it('grants implicit use only while an admin-only entry exists', async () => {
    const { store } = setup()
    await store.add('C1', 'U1', 'admin')
    await store.remove('C1', 'U1', 'allowlist')
    expect(await store.isAdmin('C1', 'U1')).toBe(true)
    expect(await store.isAllowed('C1', 'U1')).toBe(true)
    await store.remove('C1', 'U1', 'admin')
    expect(await store.isAllowed('C1', 'U1')).toBe(false)
    expect(await store.list('C1')).toEqual([])
  })

  it('preserves explicit use across promotion and demotion', async () => {
    const { store } = setup()
    await store.add('C1', 'U1', 'allowlist')
    await store.add('C1', 'U1', 'admin')
    await store.add('C1', 'U1', 'allowlist')
    expect(await store.isAdmin('C1', 'U1')).toBe(true)
    expect(await store.list('C1')).toHaveLength(1)
    await store.remove('C1', 'U1', 'admin')
    expect(await store.isAdmin('C1', 'U1')).toBe(false)
    expect(await store.isAllowed('C1', 'U1')).toBe(true)
  })
})

describe('isAdminAnywhere', () => {
  it('is true only for an admin of some channel', async () => {
    const { store } = setup()
    await store.add('C1', 'U1', 'admin')
    await store.add('C2', 'U2', 'allowlist')
    expect(await store.isAdminAnywhere('U1')).toBe(true)
    expect(await store.isAdminAnywhere('U2')).toBe(false)
    expect(await store.isAdminAnywhere('U9')).toBe(false)
  })
})
