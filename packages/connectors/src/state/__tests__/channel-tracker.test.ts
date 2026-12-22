import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelTrackerStore } from '../channel-tracker.js'
import { openDb } from '@learnn/storage-sqlite'

describe('ChannelTrackerStore', () => {
  it('is empty until set, scoped per channel, upserts', () => {
    const s = new ChannelTrackerStore(openDb(':memory:'))
    expect(s.get('T', 'C1')).toBeUndefined()
    s.set('T', 'C1', 'linear')
    s.set('T', 'C2', 'github')
    s.set('T', 'C1', 'github')
    expect(s.get('T', 'C1')).toBe('github')
    expect(s.get('T', 'C2')).toBe('github')
  })
  it('survives a re-open', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ct-')), 'db.sqlite')
    const a = openDb(path)
    new ChannelTrackerStore(a).set('T', 'C1', 'linear')
    a.close()
    expect(new ChannelTrackerStore(openDb(path)).get('T', 'C1')).toBe('linear')
  })
})
