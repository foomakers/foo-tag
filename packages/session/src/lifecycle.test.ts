import { describe, it, expect } from 'vitest'
import { archiveJob, redoJob, reopenJob } from './lifecycle.js'
import type { JobState } from './stop-resume.js'

const job = (o: Partial<JobState> = {}): JobState => ({
  status: 'done',
  blocks: [],
  activeRunId: null,
  queuedInputs: [],
  jobId: 'job-1',
  ...o,
})
const ok = async () => ({ verified: true as const })

describe('archiveJob', () => {
  it('archives after a verified save', async () => {
    const r = await archiveJob({ save: ok }, job())
    expect(r.outcome).toBe('archived')
  })

  it('keeps the job when the save is unverified', async () => {
    const r = await archiveJob({ save: async () => ({ verified: false, reason: 'x' }) }, job())
    expect(r).toEqual({ outcome: 'save_failed', reason: 'x' })
  })

  it('refuses while a run is active', async () => {
    const r = await archiveJob({ save: ok }, job({ activeRunId: 'r' }))
    expect(r.outcome).toBe('run_active')
  })
})

describe('reopenJob', () => {
  it('advances the generation of a closed job only', () => {
    expect(reopenJob(job({ status: 'closed', generation: 2 }))).toMatchObject({
      outcome: 'reopened',
      generation: 3,
    })
    expect(reopenJob(job()).outcome).toBe('not_closed')
  })
})

describe('redoJob', () => {
  it('does not start when the save is unverified', async () => {
    const started: string[] = []
    const r = await redoJob(
      {
        save: async () => ({ verified: false, reason: 'x' }),
        stop: async () => true,
        start: async t => void started.push(t),
      },
      job(),
      'again',
    )
    expect(r.outcome).toBe('save_failed')
    expect(started).toEqual([])
  })
})
