import { describe, it, expect } from 'vitest'
import { testTempDir } from '../../__tests__/temp-dir.js'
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
    const path = join(testTempDir('ct-'), 'db.sqlite')
    const a = openDb(path)
    try {
      await new SqliteChannelTrackers(a).set('T', 'C1', 'org/web', 'linear')
    } finally {
      a.close()
    }
    const second = openDb(path)
    try {
      expect(await new SqliteChannelTrackers(second).get('T', 'C1', 'org/web')).toBe('linear')
    } finally {
      second.close()
    }
  })
})
