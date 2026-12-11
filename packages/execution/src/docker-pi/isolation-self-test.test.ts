import { describe, expect, it, vi } from 'vitest'
import { runIsolationSelfTest } from './isolation-self-test.js'

const targets = { database: '/host/service.sqlite', workspace: '/host/jobs/other' }
const checks = ['network', 'database', 'workspace'] as const

describe('running-container isolation checks', () => {
  it('requires explicit denial from each probe in the same container', async () => {
    const exec = vi.fn(async (_args: readonly string[]) => 'denied\n')
    await runIsolationSelfTest(exec, 'job-id', targets)
    expect(exec).toHaveBeenCalledTimes(3)
    for (const [index, call] of exec.mock.calls.entries()) {
      expect(call[0]).toEqual(expect.arrayContaining(['exec', 'job-id', 'node', checks[index]]))
    }
    expect(exec.mock.calls[1]?.[0]).toContain(targets.database)
    expect(exec.mock.calls[2]?.[0]).toContain(targets.workspace)
  })

  it.each(checks.flatMap(check => ['reachable', '', 'error'].map(result => ({ check, result }))))(
    'rejects $check when its result is "$result"',
    async ({ check, result }) => {
      const exec = async (args: readonly string[]) => {
        if (!args.includes(check)) return 'denied'
        if (result === 'error') throw new Error('probe unavailable')
        return result
      }
      await expect(runIsolationSelfTest(exec, 'job-id', targets)).rejects.toThrow(check)
    },
  )
})

