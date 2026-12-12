import { describe, it, expect } from 'vitest'
import { stopJob, resumeJob, type Block, type JobState, type StopDeps } from '../stop-resume.js'

function job(overrides: Partial<JobState> = {}): JobState {
  return {
    status: 'open',
    blocks: [],
    activeRunId: 'run-1',
    queuedInputs: ['queued-1', 'queued-2'],
    ...overrides,
  }
}

function okDeps() {
  const revoked: string[] = []
  return {
    revoked,
    async revoke(runId: string) {
      revoked.push(runId)
      return { revoked: true }
    },
  }
}

describe('stopJob (session, T-2)', () => {
  it('AC1: revokes the active run, stops it, adds manual_stop, keeps queued inputs', async () => {
    const deps = okDeps()
    const result = await stopJob(job(), deps)
    expect(result.outcome).toBe('stopped')
    expect(deps.revoked).toEqual(['run-1'])
    expect(result.job.blocks).toContain('manual_stop')
    expect(result.job.activeRunId).toBeNull()
    expect(result.job.queuedInputs).toEqual(['queued-1', 'queued-2'])
  })

  it('AC3: stop with no active run sets manual_stop with no error, no revoke call', async () => {
    const deps = okDeps()
    const result = await stopJob(job({ activeRunId: null }), deps)
    expect(result.outcome).toBe('stopped')
    expect(result.job.blocks).toContain('manual_stop')
    expect(deps.revoked).toEqual([])
  })

  it('AC3: double stop is idempotent — second confirms already-stopped state', async () => {
    const deps = okDeps()
    const once = await stopJob(job(), deps)
    const twice = await stopJob(once.job, deps)
    expect(twice.outcome).toBe('already_stopped')
    expect(twice.job.blocks.filter((b: Block) => b === 'manual_stop')).toHaveLength(1)
  })

  it('fail-closed: a failed revoke does not acknowledge the stop and changes no state', async () => {
    const deps: StopDeps = { revoke: async () => ({ revoked: false, reason: 'boom' }) }
    const input = job()
    const result = await stopJob(input, deps)
    expect(result.outcome).toBe('revoke_failed')
    expect(result.reason).toBe('boom')
    expect(result.job).toEqual(input)
  })

  it('edge: stop on a done/closed job is refused with no state change', async () => {
    const deps = okDeps()
    const result = await stopJob(job({ status: 'done' }), deps)
    expect(result.outcome).toBe('job_closed')
    expect(result.job.blocks).not.toContain('manual_stop')
    expect(deps.revoked).toEqual([])
  })
})

describe('resumeJob (session, T-2)', () => {
  it('AC2: removes manual_stop and reports resumed', () => {
    const result = resumeJob(job({ blocks: ['manual_stop'] }))
    expect(result.outcome).toBe('resumed')
    expect(result.job.blocks).not.toContain('manual_stop')
  })

  it('AC4: with another block present, removes only manual_stop; job stays blocked', () => {
    const result = resumeJob(job({ blocks: ['manual_stop', 'budget'] }))
    expect(result.outcome).toBe('resumed_still_blocked')
    expect(result.job.blocks).toEqual(['budget'])
  })

  it('AC5: no manual_stop is a no-op (nothing to resume)', () => {
    const input = job({ blocks: ['budget'] })
    const result = resumeJob(input)
    expect(result.outcome).toBe('nothing_to_resume')
    expect(result.job).toEqual(input)
  })

  it('AC5: double resume is idempotent — second is nothing-to-resume', () => {
    const first = resumeJob(job({ blocks: ['manual_stop'] }))
    const second = resumeJob(first.job)
    expect(second.outcome).toBe('nothing_to_resume')
  })
})
