import type { NetworkRules } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { decideEgress } from './policy.js'

const PUBLIC = '140.82.121.4'
const open: NetworkRules = { level: 'open' }
const none: NetworkRules = { level: 'none' }
const allowlist = (...domains: string[]): NetworkRules => ({ level: 'allowlist', domains })

/** The decision and the names asked to DNS. */
async function decide(network: NetworkRules, host: string, port = 443, addresses = [PUBLIC]) {
  const resolved: string[] = []
  const decision = await decideEgress(network, { host, port }, async name => {
    resolved.push(name)
    return addresses
  })
  return { decision, resolved }
}
const allowed = (address = PUBLIC) => ({ address })
const refused = (reason: string) => ({ refused: reason })

describe('decideEgress', () => {
  it.each([80, 443])('forwards to the resolved address on port %i', async port => {
    const { decision, resolved } = await decide(open, 'example.com', port)
    expect(decision).toEqual(allowed())
    expect(resolved).toEqual(['example.com'])
  })

  it.each<[string, NetworkRules, string, number]>([
    ['network-none', none, 'example.com', 443],
    ['domain-not-allowed', allowlist('github.com'), 'evil.com', 443],
    ['port-not-allowed', open, 'example.com', 22],
    ['port-not-allowed', allowlist('a.com'), 'a.com', 8443],
  ])('refuses with %s without asking DNS', async (reason, ...call) => {
    expect(await decide(...call)).toEqual({ decision: refused(reason), resolved: [] })
  })

  it.each([
    ['github.com', 'github.com', true],
    ['github.com', 'GitHub.com', true],
    ['github.com', 'github.com.', true],
    ['github.com', 'api.github.com', false],
    ['github.com', 'notgithub.com', false],
    ['github.com', 'github.com.evil.com', false],
    ['*.github.com', 'api.github.com', true],
    ['*.github.com', 'a.b.github.com', true],
    ['*.github.com', 'github.com', false],
    ['*.github.com', 'evilgithub.com', false],
  ])('%s matches %s: %s', async (domain, host, matches) => {
    const { decision } = await decide(allowlist('other.com', domain), host)
    expect(decision).toEqual(matches ? allowed() : refused('domain-not-allowed'))
  })

  it('never matches an address against an allowlist', async () => {
    const { decision } = await decide(allowlist('github.com'), PUBLIC)
    expect(decision).toEqual(refused('domain-not-allowed'))
  })

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '127.9.9.9',
    '169.254.169.254',
    '169.254.170.2',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:140.82.121.4',
    '64:ff9b::a9fe:a9fe',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::',
    'not an address',
  ])('refuses a name that resolves to %s, open or listed', async address => {
    for (const network of [open, allowlist('example.com')]) {
      const { decision } = await decide(network, 'example.com', 443, [address])
      expect(decision).toEqual(refused('address-not-public'))
    }
  })

  it.each(['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450::1'])(
    'forwards to the public address %s',
    async address => {
      const { decision } = await decide(open, 'example.com', 443, [address])
      expect(decision).toEqual(allowed(address))
    },
  )

  it('refuses when any address is not public (rebinding), else pins the first', async () => {
    const mixed = await decide(open, 'example.com', 443, [PUBLIC, '10.0.0.1'])
    expect(mixed.decision).toEqual(refused('address-not-public'))
    const two = await decide(open, 'example.com', 443, ['8.8.8.8', PUBLIC])
    expect(two.decision).toEqual(allowed('8.8.8.8'))
    const no = await decide(open, 'example.com', 443, [])
    expect(no.decision).toEqual(refused('address-not-public'))
  })

  it('leaves a failed resolution to the caller: it is no denial', async () => {
    const down = new Error('ENOTFOUND')
    const decision = decideEgress(open, { host: 'x.com', port: 443 }, () => Promise.reject(down))
    await expect(decision).rejects.toBe(down)
  })
})
