import { describe, expect, it } from 'vitest'
import { networkSchema } from '../network.js'

const allowlist = (...domains: unknown[]) => ({ level: 'allowlist', domains })
const hosts = (n: number) => Array.from({ length: n }, (_, i) => `h${i}.example.com`)
const label = 'a'.repeat(63)

describe('networkSchema', () => {
  it.each([
    { level: 'none' },
    { level: 'open' },
    allowlist('github.com', '*.npmjs.org'),
    allowlist('xn--bcher-kva.example', 'a-b.c1.co.uk'),
    allowlist(...hosts(50)),
  ])('accepts %j', network => {
    expect(networkSchema.parse(network)).toStrictEqual(network)
  })

  it('compares domains without case or surrounding spaces', () => {
    expect(networkSchema.parse(allowlist(' GitHub.com ', '*.NPMJS.org'))).toStrictEqual(
      allowlist('github.com', '*.npmjs.org'),
    )
  })

  it.each([
    ['an unknown level', { level: 'some' }],
    ['no level', { domains: ['github.com'] }],
    ['an unknown field', { level: 'none', ports: [22] }],
    ['domains without an allowlist', { level: 'open', domains: ['github.com'] }],
    ['an allowlist without domains', { level: 'allowlist' }],
    ['an empty allowlist', allowlist()],
    ['51 domains', allowlist(...hosts(51))],
  ])('refuses %s', (_, network) => {
    expect(networkSchema.safeParse(network).success).toBe(false)
  })

  it.each([
    ['a scheme', 'https://github.com'],
    ['a port', 'github.com:443'],
    ['a path', 'github.com/foomakers'],
    ['an IPv4 address', '10.0.0.1'],
    ['a short IPv4 address', '127.1'],
    ['an IPv6 address', '[::1]'],
    ['a single label', 'localhost'],
    ['every host', '*'],
    ['a whole top-level domain', '*.com'],
    ['an inner wildcard', 'api.*.com'],
    ['a partial wildcard', 'a*.github.com'],
    ['a trailing dot', 'github.com.'],
    ['an empty label', 'github..com'],
    ['a leading dash', '-a.github.com'],
    ['a trailing dash', 'a-.github.com'],
    ['a non-ASCII name', 'bücher.example'],
    ['a line break', 'github.com\nevil.com'],
    ['a label over 63', `a${label}.com`],
    ['a name over 253', `${[label, label, label, label].join('.')}.com`],
    ['an empty entry', ''],
    ['a number', 1],
  ])('refuses %s, at its place', (_, domain) => {
    const result = networkSchema.safeParse(allowlist('github.com', domain))
    expect(result.error?.issues[0]?.path).toEqual(['domains', 1])
  })
})
