import type { SandboxProviderFactory } from '../provider-resolver.js'
import { DockerPiSandboxProvider, type DockerPiProviderDeps } from './provider.js'

/**
 * Factory for the `docker-pi` name in `ProviderFactories`. An unusable config
 * throws here so the resolver raises `ProviderConstructionError` and the caller
 * fails closed.
 */
export function createDockerPiFactory(deps: DockerPiProviderDeps): SandboxProviderFactory {
  return () => {
    if (deps.image.trim() === '') throw new Error('docker-pi requires a container image')
    return new DockerPiSandboxProvider(deps)
  }
}
