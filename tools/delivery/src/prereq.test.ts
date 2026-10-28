import { describe, expect, it } from 'vitest'
import { checkPrereqs, resolveProvider } from './prereq.js'
import { fakeProbes } from './test-utils/fakes.js'

describe('resolveProvider', () => {
  it('defaults to managed-agents', () => {
    expect(resolveProvider(undefined)).toBe('managed-agents')
  })

  it('accepts the two known providers', () => {
    expect(resolveProvider('docker-pi')).toBe('docker-pi')
    expect(resolveProvider(' managed-agents ')).toBe('managed-agents')
  })

  it('fails closed with a clear message on an unknown provider', () => {
    expect(() => resolveProvider('aws')).toThrow(/unknown sandbox.provider "aws"/)
  })
})

describe('checkPrereqs', () => {
  it('managed-agents needs the env file and the credential-proxy tunnel', () => {
    const ok = checkPrereqs('managed-agents', fakeProbes())
    expect(ok.ok).toBe(true)
    const noTunnel = checkPrereqs(
      'managed-agents',
      fakeProbes({ credentialProxyTunnelReachable: () => false }),
    )
    expect(noTunnel.missing.join(' ')).toContain('credential-proxy tunnel')
  })

  it('docker-pi needs the env file and a running Docker runtime', () => {
    const ok = checkPrereqs('docker-pi', fakeProbes())
    expect(ok.ok).toBe(true)
    const noDocker = checkPrereqs('docker-pi', fakeProbes({ dockerRunning: () => false }))
    expect(noDocker.missing.join(' ')).toContain('Docker runtime')
  })

  it('reports a missing env file for either provider', () => {
    const r = checkPrereqs('managed-agents', fakeProbes({ envFilePresent: () => false }))
    expect(r.ok).toBe(false)
    expect(r.missing.join(' ')).toContain('env file')
  })
})
