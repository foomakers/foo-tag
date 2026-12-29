import { isDeepStrictEqual } from 'node:util'
import type { CloudEnvironmentStore, NetworkRules } from '@learnn/shared'
import { ManagedAgentsSessionError, type ManagedAgentsSdk } from './sdk.js'

interface CloudEnvironmentDeps {
  sdk: Required<Pick<ManagedAgentsSdk, 'provisionEnvironment'>>
  store: CloudEnvironmentStore
}

/** Never change the rules of an id another worker may be about to use. */
export async function cloudEnvironmentFor(
  { sdk, store }: CloudEnvironmentDeps,
  { environmentId, network }: { environmentId: string; network: NetworkRules },
): Promise<string> {
  const current = await store.getCloudEnvironment(environmentId)
  const request = { name: `foo-tag ${environmentId}`, network }
  const reuse = current && isDeepStrictEqual(current.network, network)
  let cloudId: string
  try {
    cloudId = await sdk.provisionEnvironment(
      reuse ? { ...request, cloudId: current.cloudId } : request,
    )
  } catch (error) {
    // A downgrade can remove the cloud environment while its id is still cached.
    if (!reuse || !(error instanceof ManagedAgentsSessionError) || error.status !== 404) throw error
    cloudId = await sdk.provisionEnvironment(request)
  }
  const applied = { cloudId, network }
  if (!isDeepStrictEqual(current, applied)) await store.putCloudEnvironment(environmentId, applied)
  return cloudId
}
