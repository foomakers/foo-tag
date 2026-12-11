import { fakeModelProxy } from '../test-utils/fake-model-proxy.js'
import { describe, it, expect } from 'vitest'
import type { SandboxConfig } from '@learnn/shared'
import { createProviderResolver, ProviderConstructionError } from '../provider-resolver.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { createDockerPiFactory } from './factory.js'
import { DockerPiSandboxProvider, type DockerPiProviderDeps } from './provider.js'

const config: SandboxConfig = { provider: 'managed-agents', channelOverrides: { C1: 'docker-pi' } }
const deps: DockerPiProviderDeps = {
  modelProxy: fakeModelProxy,
  lifecycle: new DockerLifecycle(new FakeDockerRuntime()),
  resolveMount: async () => ({ commit: 'c', skills: [] }),
  prepareWorkspace: async () => '/w',
  image: 'img',
  sockets: [],
}

describe('docker-pi factory registration', () => {
  it('resolves name docker-pi to a DockerPiSandboxProvider', () => {
    const resolver = createProviderResolver(config, { 'docker-pi': createDockerPiFactory(deps) })
    expect(resolver.nameFor('C1')).toBe('docker-pi')
    expect(resolver.resolve('C1')).toBeInstanceOf(DockerPiSandboxProvider)
  })

  it('construction failure surfaces as ProviderConstructionError', () => {
    const resolver = createProviderResolver(config, {
      'docker-pi': createDockerPiFactory({ ...deps, image: ' ' }),
    })
    expect(() => resolver.resolve('C1')).toThrow(ProviderConstructionError)
  })
})
