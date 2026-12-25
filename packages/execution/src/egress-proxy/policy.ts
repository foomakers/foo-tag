import { BlockList, isIP } from 'node:net'
import type { EgressDenialReason, NetworkRules } from '@learnn/shared'

export type EgressDecision = { readonly address: string } | { readonly refused: EgressDenialReason }

const PORTS = [80, 443]

function blockList(family: 'ipv4' | 'ipv6', subnets: [string, number][]): BlockList {
  const list = new BlockList()
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, family)
  return list
}

const reservedV4 = blockList('ipv4', [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])

// Only global unicast is public in IPv6; these are the reserved blocks inside it.
const globalV6 = blockList('ipv6', [['2000::', 3]])
const reservedV6 = blockList('ipv6', [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
])

function isPublic(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !reservedV4.check(address, 'ipv4')
    case 6:
      return globalV6.check(address, 'ipv6') && !reservedV6.check(address, 'ipv6')
    default:
      return false
  }
}

/** `*.name` covers every subdomain of `name`, not `name` itself. */
const matches = (domain: string, host: string) =>
  domain.startsWith('*.') ? host.endsWith(domain.slice(1)) : host === domain

/**
 * Level, domain, port, and only then DNS: a blocked name is never resolved. Every address
 * must be public, and the first one is returned to connect to (no second lookup).
 */
export async function decideEgress(
  network: NetworkRules,
  { host, port }: { host: string; port: number },
  resolve: (name: string) => Promise<string[]>,
): Promise<EgressDecision> {
  if (network.level === 'none') return { refused: 'network-none' }
  const name = host.toLowerCase().replace(/\.$/, '')
  if (network.level === 'allowlist' && !network.domains.some(domain => matches(domain, name)))
    return { refused: 'domain-not-allowed' }
  if (!PORTS.includes(port)) return { refused: 'port-not-allowed' }
  const addresses = await resolve(name)
  const [address] = addresses
  if (address === undefined || !addresses.every(isPublic)) return { refused: 'address-not-public' }
  return { address }
}
