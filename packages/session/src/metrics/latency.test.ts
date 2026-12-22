import { expect, it } from 'vitest'
import { SessionTimings, readTimings } from './latency.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

it('retains the first successful observation for each job and timing kind', async () => {
  const db = openTestDb()
  const timings = new SessionTimings(sessionStore(db), () => 8100)
  expect(await readTimings(sessionStore(db))).toEqual([])
  for (const kind of ['reaction', 'progress', 'ready'] as const) {
    await timings.capture('job', kind, 8000)
    await timings.capture('job', kind, 7000)
  }
  await timings.capture('other', 'ready', 8200)
  expect(await readTimings(sessionStore(db))).toEqual([
    { kind: 'reaction', ms: 100 },
    { kind: 'progress', ms: 100 },
    { kind: 'ready', ms: 100 },
  ])
  db.close()
})
