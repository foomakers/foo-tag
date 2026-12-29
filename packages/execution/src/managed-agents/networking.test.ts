import type { NetworkRules } from '@learnn/shared'
import { expect, it } from 'vitest'
import { cloudNetworking } from './networking.js'

const limited = (...hosts: string[]) => ({
  type: 'limited',
  allowed_hosts: hosts,
  allow_mcp_servers: true,
  allow_package_managers: false,
})

it.each<[NetworkRules, object]>([
  [{ level: 'none' }, limited()],
  [
    { level: 'allowlist', domains: ['github.com', '*.npmjs.org'] },
    limited('github.com', '*.npmjs.org'),
  ],
  [{ level: 'open' }, { type: 'unrestricted' }],
])('maps %j', (network, networking) => {
  expect(cloudNetworking(network)).toStrictEqual(networking)
})
