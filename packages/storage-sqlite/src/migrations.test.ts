import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS } from './migrations.js'
import { openDb } from './open.js'
import { openSqliteStorage } from './storage.js'

// Fingerprint of the schema as shipped before the storage move (ADR-009): data needs no migration.
describe('MIGRATIONS', () => {
  it('stay byte-identical to the schema shipped before the storage move', () => {
    const digest = createHash('sha256').update(MIGRATIONS.join('\n--\n')).digest('hex')
    expect(digest).toBe('da53138a82f99fce80eca9dc6417dbe7d0d3f7b6b447fbcab0f359ce1ea62d0a')
  })
})

describe('thread settings migration', () => {
  it('adds the Connector selection to a table without it, keeping its rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learnntag-mig-'))
    const path = join(dir, 'prev.sqlite')
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
    try {
      const prev = openDb(path)
      prev.exec('DROP TABLE IF EXISTS thread_settings')
      prev.exec(`CREATE TABLE thread_settings (
        team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
        model TEXT, effort TEXT, PRIMARY KEY (team_id, channel_id, thread_ts))`)
      prev.exec(`INSERT INTO thread_settings VALUES ('T1', 'C1', '100.0', 'm1', 'low')`)
      prev.close()
      for (const connectors of [undefined, ['crm']]) {
        const storage = openSqliteStorage(path)
        const s = storage.ports.collaboration.threadSettings
        expect(await s.getThreadSettings(thread)).toEqual({
          model: 'm1',
          effort: 'low',
          ...(connectors && { connectors }),
        })
        await s.setThreadSettings(thread, { connectors: ['crm'] })
        await storage.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds the environment choice to a table without it, keeping its rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learnntag-mig-'))
    const path = join(dir, 'prev.sqlite')
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
    try {
      const prev = openDb(path)
      prev.exec('DROP TABLE IF EXISTS thread_settings')
      prev.exec(`CREATE TABLE thread_settings (
        team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
        model TEXT, effort TEXT, connectors TEXT, PRIMARY KEY (team_id, channel_id, thread_ts))`)
      prev.exec(`INSERT INTO thread_settings VALUES ('T1', 'C1', '100.0', 'm1', NULL, '["crm"]')`)
      prev.close()
      for (const environmentId of [undefined, 'e1']) {
        const storage = openSqliteStorage(path)
        const s = storage.ports.collaboration.threadSettings
        expect(await s.getThreadSettings(thread)).toEqual({
          model: 'm1',
          connectors: ['crm'],
          ...(environmentId && { environmentId }),
        })
        await s.setThreadSettings(thread, { environmentId: 'e1' })
        await storage.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('opens a database at the previous schema, keeps its rows, and settings work', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'learnntag-mig-'))
    const path = join(dir, 'prev.sqlite')
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
    try {
      const prev = openDb(path)
      prev.exec('DROP TABLE IF EXISTS thread_settings')
      prev.exec(`INSERT INTO inputs (team_id, channel_id, event_id, thread_ts, text)
                 VALUES ('T1', 'C1', 'E1', '100.0', 'original')`)
      prev.close()
      const storage = openSqliteStorage(path)
      try {
        expect(storage.db.prepare('SELECT text FROM inputs').all()).toEqual([{ text: 'original' }])
        const s = storage.ports.collaboration.threadSettings
        expect(await s.getThreadSettings(thread)).toEqual({})
        await s.setThreadSettings(thread, { model: 'm1', effort: 'low' })
        expect(await s.getThreadSettings(thread)).toEqual({ model: 'm1', effort: 'low' })
      } finally {
        await storage.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
