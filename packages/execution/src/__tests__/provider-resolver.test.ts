import { describe, it, expect } from 'vitest'
import type { SandboxConfig } from '@learnn/shared'
import {
  createProviderResolver,
  resolveProviderName,
  ProviderConstructionError,
} from '../provider-resolver.js'
import { InMemoryFakeSandboxProvider } from '../test-utils/index.js'

const config: SandboxConfig = {
  provider: 'managed-agents',
  channelOverrides: { C_OVERRIDE: 'docker-pi' },
}

describe('resolveProviderName (channel > global, AC-2)', () => {
  it('uses the global value for a channel without an override', () => {
    expect(resolveProviderName(config, 'C_PLAIN')).toBe('managed-agents')
  })

  it('uses the global value when no channel is given', () => {
    expect(resolveProviderName(config)).toBe('managed-agents')
  })

  it('lets a per-channel override win over the global value', () => {
    expect(resolveProviderName(config, 'C_OVERRIDE')).toBe('docker-pi')
  })
})

describe('createProviderResolver (resolve + instantiate, AC-1)', () => {
  const factories = { 'managed-agents': () => new InMemoryFakeSandboxProvider() }

  it('instantiates the resolved provider through the interface', () => {
    const resolver = createProviderResolver(config, factories)
    expect(resolver.nameFor('C_PLAIN')).toBe('managed-agents')
    expect(resolver.resolve('C_PLAIN')).toBeInstanceOf(InMemoryFakeSandboxProvider)
  })

  it('fails closed when the resolved provider has no registered factory (AC-3 boundary)', () => {
    const resolver = createProviderResolver(config, factories)
    // C_OVERRIDE resolves to docker-pi, whose impl is out of scope / unregistered.
    expect(() => resolver.resolve('C_OVERRIDE')).toThrow(ProviderConstructionError)
  })

  it('surfaces a construction failure as ProviderConstructionError (no job starts)', () => {
    const boom = {
      'managed-agents': (): never => {
        throw new Error('sdk unavailable')
      },
    }
    const resolver = createProviderResolver(config, boom)
    expect(() => resolver.resolve('C_PLAIN')).toThrow(/failed to construct provider/)
  })
})
