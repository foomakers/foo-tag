import { describe, expect, it, vi } from 'vitest'
import { FakeConversationPublisher } from '@learnn/shared/test-utils'
import { jobKey, type SkillExecutor } from '@learnn/session'
import { executeRequest, stopRun, type ExecuteDeps } from '../execute.js'
import type { RunRequest } from '../request.js'

const request: RunRequest = {
  id: 'r1',
  threadTs: '1.1',
  teamId: 'T1',
  invocation: {
    channelId: 'C1',
    repo: 'o/r',
    skill: 'refine',
    input: 'go',
    grants: { connectors: [], levels: [] },
  },
}
const target = { teamId: 'T1', channelId: 'C1', threadTs: '1.1' }

function setup(executor: SkillExecutor, publishSkill?: ExecuteDeps['runtimeFor']) {
  const publisher = new FakeConversationPublisher()
  const stop = vi.fn(async () => {})
  const jobs = { get: (key: string) => (key === jobKey(target) ? { jobId: 'job-1' } : null) }
  const deps = {
    runtimeFor: publishSkill ?? (() => ({ skills: { runnable: [], errors: [] }, executor })),
    scope: { jobs },
    provider: { stop },
    publisher,
    botName: 'bot',
  } as unknown as ExecuteDeps
  return { deps, publisher, stop }
}

describe('executeRequest', () => {
  it('runs the invocation in the thread scope and posts the answer', async () => {
    const run = vi.fn(async () => ({ status: 'completed' as const, output: 'done' }))
    const { deps, publisher } = setup({ run })
    await executeRequest(deps, request)
    expect(run).toHaveBeenCalledWith(
      request.invocation,
      expect.objectContaining({ channelId: 'C1', threadTs: '1.1', teamId: 'T1' }),
    )
    expect(publisher.replies).toHaveLength(1)
  })

  it('replies that the session could not start when the executor fails (self-test red)', async () => {
    const { deps, publisher } = setup({
      run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }),
    })
    await executeRequest(deps, request)
    expect(JSON.stringify(publisher.replies)).toContain("couldn't start the skill session")
  })

  it('posts nothing for a stopped run', async () => {
    const { deps, publisher } = setup({ run: async () => ({ status: 'stopped', output: '' }) })
    await executeRequest(deps, request)
    expect(publisher.replies).toHaveLength(0)
  })

  it('stopRun stops the thread container; no run is a no-op', async () => {
    const { deps, stop } = setup({ run: async () => ({ status: 'stopped', output: '' }) })
    await stopRun(deps, target)
    expect(stop).toHaveBeenCalledWith('job-1', 'C1')
    await stopRun(deps, { ...target, threadTs: '2.2' })
    expect(stop).toHaveBeenCalledTimes(1)
  })
})
