import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeStorageContract } from '@learnn/shared/storage/contract'
import { expect, it } from 'vitest'
import { SqliteInputStore } from './collaboration.js'
import { openDb } from './open.js'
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
