import { expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SessionTimings, readTimings } from './latency.js'

it('retains the first successful observation for each job and timing kind', () => {
  const db = openTestDb()
  const timings = new SessionTimings(db, () => 8100)
  expect(readTimings(db)).toEqual([])
  for (const kind of ['reaction', 'progress', 'ready'] as const) {
    timings.capture('job', kind, 8000)
    timings.capture('job', kind, 7000)
  }
  timings.capture('other', 'ready', 8200)
  expect(readTimings(db)).toEqual([
    { kind: 'reaction', ms: 100 },
    { kind: 'progress', ms: 100 },
    { kind: 'ready', ms: 100 },
  ])
  db.close()
})
