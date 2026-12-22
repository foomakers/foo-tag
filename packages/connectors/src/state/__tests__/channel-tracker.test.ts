import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, SqliteChannelTrackers } from '@learnn/storage-sqlite'

describe('ChannelTrackerStore', () => {
  it('is empty until set, scoped per channel, upserts', async () => {
    const s = new SqliteChannelTrackers(openDb(':memory:'))
    expect(await s.get('T', 'C1')).toBeUndefined()
    await s.set('T', 'C1', 'linear')
    await s.set('T', 'C2', 'github')
    await s.set('T', 'C1', 'github')
    expect(await s.get('T', 'C1')).toBe('github')
    expect(await s.get('T', 'C2')).toBe('github')
  })
  it('survives a re-open', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ct-')), 'db.sqlite')
    const a = openDb(path)
    await new SqliteChannelTrackers(a).set('T', 'C1', 'linear')
    a.close()
    expect(await new SqliteChannelTrackers(openDb(path)).get('T', 'C1')).toBe('linear')
  })
})
