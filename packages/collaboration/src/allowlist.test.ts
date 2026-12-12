import { describe, expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { runAllowlistMigration, SqliteAllowlistStore } from './index.js'

function setup() {
  const db = openTestDb()
  runAllowlistMigration(db)
  return { db, store: new SqliteAllowlistStore(db) }
}

describe('channel allowlist', () => {
  it('keeps one entry per channel and Slack ID across migrations', () => {
    const { db, store } = setup()
    store.add('C1', 'U1', 'allowlist')
    store.add('C1', 'U1', 'allowlist')
    store.add('C2', 'U1', 'admin')
    runAllowlistMigration(db)

    const reopened = new SqliteAllowlistStore(db)
    expect(reopened.list('C1')).toEqual([{ slackUserId: 'U1', isAdmin: false }])
    expect(reopened.list('C2')).toEqual([{ slackUserId: 'U1', isAdmin: true }])
    expect(reopened.isAllowed('C1', 'U1')).toBe(true)
    expect(reopened.isAdmin('C1', 'U1')).toBe(false)
    expect(reopened.isAllowed('C1', 'U2')).toBe(false)
    expect(reopened.isAdmin('C1', 'U2')).toBe(false)
    reopened.remove('C1', 'U1', 'allowlist')
    expect(store.list('C1')).toEqual([])
    expect(store.isAllowed('C1', 'U1')).toBe(false)
    expect(store.isAdmin('C2', 'U1')).toBe(true)
  })

  it('grants implicit use only while an admin-only entry exists', () => {
    const { store } = setup()
    store.add('C1', 'U1', 'admin')
    store.remove('C1', 'U1', 'allowlist')
    expect(store.isAdmin('C1', 'U1')).toBe(true)
    expect(store.isAllowed('C1', 'U1')).toBe(true)
    store.remove('C1', 'U1', 'admin')
    expect(store.isAllowed('C1', 'U1')).toBe(false)
    expect(store.list('C1')).toEqual([])
  })

  it('preserves explicit use across promotion and demotion', () => {
    const { store } = setup()
    store.add('C1', 'U1', 'allowlist')
    store.add('C1', 'U1', 'admin')
    store.add('C1', 'U1', 'allowlist')
    expect(store.isAdmin('C1', 'U1')).toBe(true)
    expect(store.list('C1')).toHaveLength(1)
    store.remove('C1', 'U1', 'admin')
    expect(store.isAdmin('C1', 'U1')).toBe(false)
    expect(store.isAllowed('C1', 'U1')).toBe(true)
  })
})
