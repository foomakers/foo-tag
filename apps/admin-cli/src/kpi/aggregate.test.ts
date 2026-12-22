import { expect, it } from 'vitest'
import { PilotActivity, SessionTimings } from '@learnn/session'
import { aggregate } from './aggregate.js'
import { readPorts } from '../ports.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

it('aggregates unique completed jobs, repository skills and directly answered mentions', async () => {
  const db = openTestDb()
  const activity = new PilotActivity(sessionStore(db))
  for (const id of ['one', 'one', 'two']) await activity.completeJob(id)
  for (const skill of ['plan', 'plan', 'refine']) await activity.useSkill('org/repo', skill)
  for (const id of ['one', 'two', 'one', 'three', 'four']) await activity.mention(id)
  await activity.answered('two')
  await activity.answered('two')
  expect(await aggregate(readPorts(db))).toMatchObject({
    jobs: 2,
    skills: 2,
    mentions: 4,
    triagePercent: 25,
    refinements: 0,
  })
  db.close()
})

it('uses nearest rank independently per latency, including the low-sample boundary', async () => {
  const db = openTestDb()
  const timings = new SessionTimings(sessionStore(db), () => 2000)
  for (let ms = 20; ms > 0; ms--) await timings.capture(String(ms), 'reaction', 2000 - ms)
  for (let ms = 1; ms <= 5; ms++) await timings.capture(String(ms), 'progress', 2000 - ms)
  await timings.capture('job', 'ready', 2000)
  expect((await aggregate(readPorts(db))).latency).toEqual({
    reaction: { ms: 19, n: 20, low: false },
    progress: { ms: 5, n: 5, low: false },
    ready: { ms: 0, n: 1, low: true },
  })
  db.close()
})
