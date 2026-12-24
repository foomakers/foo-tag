import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeStorageContract } from '@learnn/shared/storage/contract'
import { expect, it } from 'vitest'
import { SqliteInputStore } from './collaboration.js'
import { openDb } from './open.js'
import { openDbReadOnly } from './read.js'
import { sessionStore } from './session.js'
import { openSqliteStorage } from './storage.js'

describeStorageContract(() => openSqliteStorage())

it('preserves a Slack follow window across a SQLite restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'learnntag-follow-'))
  const path = join(dir, 'test.sqlite')
  const thread = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
  try {
    const before = openDb(path)
    try {
      await new SqliteInputStore(before).recordMention(thread, 100_000)
    } finally {
      before.close()
    }
    const after = openDb(path)
    try {
      expect(await new SqliteInputStore(after).isFollowing(thread, 159_999, 60_000)).toBe(true)
    } finally {
      after.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reads no provider months from a read-only database that predates the caps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'learnntag-caps-'))
  const path = join(dir, 'test.sqlite')
  try {
    const old = openDb(path)
    sessionStore(old)
    for (const table of ['budget_provider_caps', 'budget_provider_months', 'budget_cap_alerts'])
      old.exec(`DROP TABLE IF EXISTS ${table}`)
    old.close()
    const db = openDbReadOnly(path)
    try {
      const store = sessionStore(db)
      expect(await store.providerMonths('2026-12')).toEqual([])
      expect((await store.ledger('2026-12-01')).available).toBe(true)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
