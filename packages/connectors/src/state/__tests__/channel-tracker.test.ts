import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openDb as open,
  runConnectorMigrations,
  SqliteChannelTrackers,
} from '@learnn/storage-sqlite'

function openDb(path: string) {
  const db = open(path)
  runConnectorMigrations(db)
  return db
}

describe('ChannelTrackerStore', () => {
  it('is empty until set, scoped per repository of a channel, upserts', async () => {
    const s = new SqliteChannelTrackers(openDb(':memory:'))
    expect(await s.get('T', 'C1', 'org/web')).toBeUndefined()
    await s.set('T', 'C1', 'org/web', 'linear')
    await s.set('T', 'C1', 'org/api', 'github')
    await s.set('T', 'C1', 'org/web', 'github')
    await s.set('T', 'C1', 'org/api', 'linear')
    expect(await s.get('T', 'C1', 'org/web')).toBe('github')
    expect(await s.get('T', 'C1', 'org/api')).toBe('linear')
    expect(await s.get('T', 'C2', 'org/web')).toBeUndefined()
  })
  it('survives a re-open', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ct-')), 'db.sqlite')
    const a = openDb(path)
    await new SqliteChannelTrackers(a).set('T', 'C1', 'org/web', 'linear')
    a.close()
    expect(await new SqliteChannelTrackers(openDb(path)).get('T', 'C1', 'org/web')).toBe('linear')
  })
})
