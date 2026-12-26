import type { NetworkRules } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { cloudEnvironmentFor } from './cloud-environment.js'

const none: NetworkRules = { level: 'none' }
const listed: NetworkRules = { level: 'allowlist', domains: ['github.com'] }

function setup() {
  const store = openSqliteStorage().ports.config
  const sdk = new FakeManagedAgentsSdk()
  const start = (environmentId: string, network: NetworkRules) =>
    cloudEnvironmentFor({ sdk, store }, { environmentId, network })
  return { store, sdk, start }
}

describe('cloudEnvironmentFor', () => {
  it('creates one per environment and remembers its id and rules', async () => {
    const { store, sdk, start } = setup()
    expect(await start('e1', none)).toBe('env_1')
    expect(await start('e2', none)).toBe('env_2')
    expect(await store.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_1', network: none })
    expect(sdk.provisioned).toEqual([
      { name: 'foo-tag e1', network: none },
      { name: 'foo-tag e2', network: none },
    ])
  })

  it('reuses the same id and confirms even unchanged rules', async () => {
    const { sdk, start } = setup()
    await start('e1', listed)
    expect(await start('e1', { level: 'allowlist', domains: ['github.com'] })).toBe('env_1')
    expect(sdk.provisioned[1]).toEqual({ cloudId: 'env_1', name: 'foo-tag e1', network: listed })
  })

  it('updates it when the rules changed', async () => {
    const { store, sdk, start } = setup()
    await start('e1', none)
    expect(await start('e1', listed)).toBe('env_1')
    expect(sdk.provisioned[1]).toEqual({ cloudId: 'env_1', name: 'foo-tag e1', network: listed })
    expect(await store.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_1', network: listed })
  })

  it('a failed update is not remembered: the next start tries again', async () => {
    const { store, sdk, start } = setup()
    await start('e1', none)
    sdk.provisionError = new Error('down')
    await expect(start('e1', listed)).rejects.toThrow('down')
    expect(await store.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_1', network: none })
    sdk.provisionError = undefined
    await start('e1', listed)
    expect(sdk.provisioned).toHaveLength(2)
  })
})
