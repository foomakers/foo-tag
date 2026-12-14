import { describe, it, expect } from 'vitest'
import { archiveJob, archiveThread, redoJob, reopenJob } from './lifecycle.js'
import { serializeCommand, type JobState } from './stop-resume.js'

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

describe('archive vs a redo run still starting (F2)', () => {
  const store = (j: JobState) => {
    const map = new Map([['t', j]])
    return {
      map,
      jobs: {
        get: (t: string) => map.get(t) ?? null,
        set: (t: string, v: JobState) => void map.set(t, v),
      },
    }
  }

  it('refuses while a redo run is pending', async () => {
    const r = await archiveJob({ save: ok }, job({ runPending: true }))
    expect(r.outcome).toBe('run_active')
  })

  it('the click waits for the in-flight command, then sees its state', async () => {
    const { map, jobs } = store(job())
    const said: string[] = []
    const command = serializeCommand(jobs, 't', async () => {
      await new Promise(r => setTimeout(r, 10))
      jobs.set('t', job({ runPending: true }))
    })
    await archiveThread({ save: ok, jobs, publish: async t => void said.push(t) }, 't')
    await command
    expect(map.get('t')?.status).toBe('done')
    expect(said.join()).not.toMatch(/is closed/)
  })
})
