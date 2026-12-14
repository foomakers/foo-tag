import { expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { PilotActivity, SessionTimings } from '@learnn/session'
import { aggregate } from './aggregate.js'

it('aggregates unique completed jobs, repository skills and directly answered mentions', () => {
  const db = openTestDb()
  const activity = new PilotActivity(db)
  for (const id of ['one', 'one', 'two']) activity.completeJob(id)
  for (const skill of ['plan', 'plan', 'refine']) activity.useSkill('org/repo', skill)
  for (const id of ['one', 'two', 'one', 'three', 'four']) activity.mention(id)
  activity.answered('two')
  activity.answered('two')
  expect(aggregate(db)).toMatchObject({
    jobs: 2,
    skills: 2,
    mentions: 4,
    triagePercent: 25,
    refinements: 0,
  })
  db.close()
})

it('uses nearest rank independently per latency, including the low-sample boundary', () => {
  const db = openTestDb()
  const timings = new SessionTimings(db, () => 2000)
  for (let ms = 20; ms > 0; ms--) timings.capture(String(ms), 'reaction', 2000 - ms)
  for (let ms = 1; ms <= 5; ms++) timings.capture(String(ms), 'progress', 2000 - ms)
  timings.capture('job', 'ready', 2000)
  expect(aggregate(db).latency).toEqual({
    reaction: { ms: 19, n: 20, low: false },
    progress: { ms: 5, n: 5, low: false },
    ready: { ms: 0, n: 1, low: true },
  })
  db.close()
})
