import { isDeepStrictEqual } from 'node:util'
import type { CloudEnvironmentStore, NetworkRules } from '@learnn/shared'
import type { ManagedAgentsSdk } from './sdk.js'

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
  const cloudId = await sdk.provisionEnvironment({
    ...(current && isDeepStrictEqual(current.network, network) && { cloudId: current.cloudId }),
    name: `foo-tag ${environmentId}`,
    network,
  })
  const applied = { cloudId, network }
  if (!isDeepStrictEqual(current, applied)) await store.putCloudEnvironment(environmentId, applied)
  return cloudId
}
