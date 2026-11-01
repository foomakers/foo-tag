import { describe, it, expect } from 'vitest'
import {
  parseThreadCommand,
  isCommandAuthorized,
  presentStopConfirmed,
  presentResumeConfirmed,
  presentResumeStillBlocked,
  presentNothingToResume,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { revokeRun } from '@learnn/execution'
import { InMemoryRunCapabilityStore } from '@learnn/execution/test-utils'
import { stopJob, resumeJob, type JobState } from '../stop-resume.js'

/**
 * End-to-end-with-fakes flow (T-5): thread command → collaboration parse/auth →
 * session stop/resume → execution revoke → thread confirmation. Fakes stand in
 * for Slack (allowlist + collected thread messages) and the execution proxy
 * (in-memory capability store).
 */
const ALLOWLIST = ['U_ALICE']

function store(runId: string): InMemoryRunCapabilityStore {
  const s = new InMemoryRunCapabilityStore()
  s.issue({ runId, jobId: 'job-1', generation: 1, token: 't', expiresAt: 0 }, ['github:write'])
  return s
}

function openJob(blocks: JobState['blocks'] = []): JobState {
  return { status: 'open', blocks, activeRunId: 'run-1', queuedInputs: ['q1'] }
}

/** Drive one thread command through the full flow, returning the thread message. */
async function handle(
  text: string,
  userId: string,
  job: JobState,
  s: InMemoryRunCapabilityStore,
): Promise<{ message: string; job: JobState }> {
  const command = parseThreadCommand(text)
  if (command === null) return { message: '', job }
  if (!isCommandAuthorized(userId, ALLOWLIST)) {
    return { message: presentUnauthorizedCommand(), job }
  }
  if (command === 'stop') {
    const result = await stopJob(job, { revoke: runId => revokeRun(runId, s) })
    return { message: presentStopConfirmed(), job: result.job }
  }
  const result = resumeJob(job)
  const message =
    result.outcome === 'nothing_to_resume'
      ? presentNothingToResume()
      : result.outcome === 'resumed_still_blocked'
        ? presentResumeStillBlocked()
        : presentResumeConfirmed()
  return { message, job: result.job }
}

describe('stop/resume full flow with fakes (T-5)', () => {
  it('AC1: stop revokes the run, blocks the job, keeps queued inputs, confirms in thread', async () => {
    const s = store('run-1')
    const { message, job } = await handle('stop', 'U_ALICE', openJob(), s)
    expect(await s.isCapabilityValid('run-1')).toBe(false)
    expect(s.grantsFor('run-1')).toEqual([])
    expect(job.blocks).toContain('manual_stop')
    expect(job.queuedInputs).toEqual(['q1'])
    expect(message).toBe(presentStopConfirmed())
  })

  it('AC2: resume after stop lifts manual_stop and confirms', async () => {
    const s = store('run-1')
    const stopped = await handle('stop', 'U_ALICE', openJob(), s)
    const resumed = await handle('resume', 'U_ALICE', stopped.job, s)
    expect(resumed.job.blocks).not.toContain('manual_stop')
    expect(resumed.message).toBe(presentResumeConfirmed())
  })

  it('AC4: resume with a budget block clears only manual_stop; job stays blocked', async () => {
    const s = store('run-1')
    const { message, job } = await handle(
      'resume',
      'U_ALICE',
      openJob(['manual_stop', 'budget']),
      s,
    )
    expect(job.blocks).toEqual(['budget'])
    expect(message).toBe(presentResumeStillBlocked())
  })

  it('AC5: resume with no manual_stop is a no-op naming nothing to resume', async () => {
    const s = store('run-1')
    const { job, message } = await handle('resume', 'U_ALICE', openJob(['budget']), s)
    expect(job.blocks).toEqual(['budget'])
    expect(message).toBe(presentNothingToResume())
  })

  it('AC6: an unauthorized stop is refused with no revoke and no state change', async () => {
    const s = store('run-1')
    const input = openJob()
    const { message, job } = await handle('stop', 'U_MALLORY', input, s)
    expect(message).toBe(presentUnauthorizedCommand())
    expect(job).toEqual(input)
    expect(await s.isCapabilityValid('run-1')).toBe(true)
  })
})
