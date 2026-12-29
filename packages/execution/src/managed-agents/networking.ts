import type { NetworkRules } from '@learnn/shared'

/** The `networking` of a cloud environment, as the Managed Agents API spells it. */
export type CloudNetworking =
  | { type: 'unrestricted' }
  | {
      type: 'limited'
      allowed_hosts: string[]
      allow_mcp_servers: boolean
      allow_package_managers: boolean
    }

/** MCP servers stay reachable: the credential proxy is one. */
export const cloudNetworking = (network: NetworkRules): CloudNetworking =>
  network.level === 'open'
    ? { type: 'unrestricted' }
    : {
        type: 'limited',
        allowed_hosts: network.level === 'allowlist' ? network.domains : [],
        allow_mcp_servers: true,
        allow_package_managers: false,
      }
