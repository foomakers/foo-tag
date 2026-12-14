import { expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { run } from '../index.js'
import { renderPilotKpis } from './render.js'

it.each(['--unknown', 'extra'])(
  'rejects unexpected status argument %s before accessing the database',
  async arg => {
    const r = await run(['status', arg], {
      env: {},
      fetch: async () => {
        throw Error('unexpected fetch')
      },
    })
    expect(r.code).toBe(2)
    expect(r.output).toContain('usage: agent')
  },
)

it('labels all empty pilot counters and latency targets', () => {
  const db = openTestDb()
  expect(renderPilotKpis(db).split('\n')).toEqual([
    'Pilot KPIs',
    'Jobs completed: 0 (target >=15)',
    'Distinct repository skills: 0 (target >=3)',
    'Triage rate: n=0 (target >=30%)',
    'Collaborative refinements: 0 (target >=5)',
    'First reaction p95: n=0 (target <=3 s)',
    'First progress p95: n=0 (target <=15 s)',
    'Job-start-ready p95: n=0 (target <=60 s)',
  ])
  db.close()
})
