import { isDeepStrictEqual } from 'node:util'
import type { CloudEnvironmentStore, NetworkRules } from '@learnn/shared'
import type { ManagedAgentsSdk } from './sdk.js'

interface CloudEnvironmentDeps {
  sdk: Required<Pick<ManagedAgentsSdk, 'provisionEnvironment'>>
  store: CloudEnvironmentStore
}

/** Id of the cloud environment that has the rules: created once, updated when they change. */
export async function cloudEnvironmentFor(
  { sdk, store }: CloudEnvironmentDeps,
  { environmentId, network }: { environmentId: string; network: NetworkRules },
): Promise<string> {
  const current = await store.getCloudEnvironment(environmentId)
  if (current && isDeepStrictEqual(current.network, network)) return current.cloudId
  const cloudId = await sdk.provisionEnvironment({
    ...(current && { cloudId: current.cloudId }),
    name: `foo-tag ${environmentId}`,
    network,
  })
  await store.putCloudEnvironment(environmentId, { cloudId, network })
  return cloudId
}
