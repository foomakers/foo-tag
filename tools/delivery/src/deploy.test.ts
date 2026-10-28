import { describe, expect, it } from 'vitest'
import { runDeploy, type DeployOptions } from './deploy.js'
import { fakeProbes, fakeRunner, indexOfCall, recordingLogger } from './test-utils/fakes.js'

interface GitState {
  status?: string
  tagsAtHead?: string
}

function gitResponses(s: GitState): Record<string, { stdout?: string; code?: number }> {
  return {
    'git rev-parse --abbrev-ref HEAD': { stdout: 'HEAD' },
    'git status --porcelain': { stdout: s.status ?? '' },
    'git tag --points-at HEAD': { stdout: s.tagsAtHead ?? 'v0.1.0' },
    'git tag --list': { stdout: 'v0.1.0' },
  }
}

const opts: DeployOptions = {
  provider: 'managed-agents',
  buildCommand: { cmd: 'pnpm', args: ['run', 'build'] },
  stopCommand: { cmd: 'svc', args: ['stop'] },
  startCommand: { cmd: 'svc', args: ['start'] },
}

describe('runDeploy', () => {
  it('builds then restarts (stop before start) on a clean tagged checkout', () => {
    const { run, calls } = fakeRunner(gitResponses({}))
    const out = runDeploy({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    expect(out.status).toBe('deployed')
    expect(out.tag).toBe('v0.1.0')
    const build = indexOfCall(calls, 'pnpm run build')
    const stop = indexOfCall(calls, 'svc stop')
    const start = indexOfCall(calls, 'svc start')
    expect(build).toBeGreaterThan(-1)
    expect(build).toBeLessThan(stop)
    expect(stop).toBeLessThan(start)
  })

  it('refuses a dirty tree before building', () => {
    const { run, calls } = fakeRunner(gitResponses({ status: ' M x.ts' }))
    const out = runDeploy({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    expect(out.status).toBe('refused')
    expect(indexOfCall(calls, 'pnpm run build')).toBe(-1)
  })

  it('refuses a non-tagged commit before building', () => {
    const { run, calls } = fakeRunner(gitResponses({ tagsAtHead: '' }))
    const out = runDeploy({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    expect(out.status).toBe('refused')
    expect(indexOfCall(calls, 'pnpm run build')).toBe(-1)
  })

  it('refuses when the provider prerequisite is missing, before building', () => {
    const { run, calls } = fakeRunner(gitResponses({}))
    const probes = fakeProbes({ credentialProxyTunnelReachable: () => false })
    const out = runDeploy({ run, log: recordingLogger(), probes }, opts)
    expect(out.status).toBe('refused')
    expect(out.failures.join(' ')).toContain('credential-proxy tunnel')
    expect(indexOfCall(calls, 'pnpm run build')).toBe(-1)
  })

  it('refuses and does not restart when the build fails', () => {
    const { run, calls } = fakeRunner({
      ...gitResponses({}),
      'pnpm run build': { code: 1 },
    })
    const out = runDeploy({ run, log: recordingLogger(), probes: fakeProbes() }, opts)
    expect(out.status).toBe('refused')
    expect(indexOfCall(calls, 'svc start')).toBe(-1)
  })
})
