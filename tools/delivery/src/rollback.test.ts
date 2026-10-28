import { describe, expect, it } from 'vitest'
import { runRollback } from './rollback.js'
import type { DeployOptions } from './deploy.js'
import { fakeProbes, fakeRunner, indexOfCall, recordingLogger } from './test-utils/fakes.js'

const opts: DeployOptions = {
  provider: 'managed-agents',
  buildCommand: { cmd: 'pnpm', args: ['run', 'build'] },
  stopCommand: { cmd: 'svc', args: ['stop'] },
  startCommand: { cmd: 'svc', args: ['start'] },
}

function base(tagsAtHead: string): Record<string, { stdout?: string }> {
  return {
    'git rev-parse --abbrev-ref HEAD': { stdout: 'HEAD' },
    'git status --porcelain': { stdout: '' },
    'git tag --points-at HEAD': { stdout: tagsAtHead },
    'git tag --list': { stdout: 'v0.1.0\nv0.2.0' },
  }
}

describe('runRollback', () => {
  it('checks out the previous tag then redeploys with the same mechanics', () => {
    const { run, calls } = fakeRunner(base('v0.2.0'))
    const out = runRollback({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    const checkout = indexOfCall(calls, 'git checkout v0.1.0')
    const build = indexOfCall(calls, 'pnpm run build')
    expect(checkout).toBeGreaterThan(-1)
    expect(checkout).toBeLessThan(build)
    expect(out.status).toBe('deployed')
  })

  it('refuses when there is no previous tag', () => {
    const { run, calls } = fakeRunner({ ...base('v0.1.0'), 'git tag --list': { stdout: 'v0.1.0' } })
    const out = runRollback({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    expect(out.status).toBe('refused')
    expect(out.failures.join(' ')).toContain('no previous tag')
    expect(indexOfCall(calls, 'git checkout')).toBe(-1)
  })

  it('refuses when there is no current tag to roll back from', () => {
    const { run } = fakeRunner({ ...base(''), 'git tag --list': { stdout: '' } })
    const out = runRollback({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    expect(out.status).toBe('refused')
    expect(out.failures.join(' ')).toContain('no current tag')
  })
})
