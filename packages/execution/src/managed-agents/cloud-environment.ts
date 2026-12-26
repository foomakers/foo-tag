import { isDeepStrictEqual } from 'node:util'
import type { CloudEnvironmentStore, NetworkRules } from '@learnn/shared'
import type { ManagedAgentsSdk } from './sdk.js'

interface CloudEnvironmentDeps {
  sdk: Required<Pick<ManagedAgentsSdk, 'provisionEnvironment'>>
  store: CloudEnvironmentStore
}

/** Reapply the snapshot on every start. A previous remote update may have outlived a failed write. */
export async function cloudEnvironmentFor(
  { sdk, store }: CloudEnvironmentDeps,
  { environmentId, network }: { environmentId: string; network: NetworkRules },
): Promise<string> {
  const current = await store.getCloudEnvironment(environmentId)
  const cloudId = await sdk.provisionEnvironment({
    ...(current && { cloudId: current.cloudId }),
    name: `foo-tag ${environmentId}`,
    network,
  })
  const applied = { cloudId, network }
  if (!isDeepStrictEqual(current, applied)) await store.putCloudEnvironment(environmentId, applied)
  return cloudId
}
