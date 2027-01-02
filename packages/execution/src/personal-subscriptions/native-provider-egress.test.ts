import { expect, it, vi } from 'vitest'
import { admittedNativeProviderAddress, nativeProviderEgress } from './native-provider-egress.js'

it('requires exact trusted host and TCP 443 before DNS; no wildcard or raw IP bypass', async () => {
  const resolve = vi.fn(async () => ['93.184.216.34'])
  const hosts = ['api.example.test']
  for (const [host, port] of [
    ['other.example.test', 443],
    ['api.example.test.evil.test', 443],
    ['api.example.test', 80],
    ['127.0.0.1', 443],
    ['api.example.test.', 443],
  ] as const) {
    expect(await admittedNativeProviderAddress(hosts, { host, port }, resolve)).toBeUndefined()
  }
  expect(resolve).not.toHaveBeenCalled()
  expect(
    await admittedNativeProviderAddress(hosts, { host: 'api.example.test', port: 443 }, resolve),
  ).toBe('93.184.216.34')
  expect(resolve).toHaveBeenCalledExactlyOnceWith('api.example.test')
})
it('rejects mixed public/private DNS answers and missing records without dialing', async () => {
  const hosts = ['api.example.test']
  const target = { host: hosts[0]!, port: 443 }
  for (const addresses of [['93.184.216.34', '127.0.0.1'], ['169.254.169.254'], ['::1'], []])
    expect(
      await admittedNativeProviderAddress(hosts, target, async () => addresses),
    ).toBeUndefined()
})
it('rejects unsafe provider hostname configuration and does not approve anything by default', async () => {
  for (const value of [
    '*.example.test',
    '127.0.0.1',
    'https://api.example.test',
    'api.example.test:443',
  ])
    expect(() => nativeProviderEgress({ codex: [value] })).toThrow('hostname refused')
  await expect(
    nativeProviderEgress({})(
      { teamId: 't', userId: 'u', accountId: 'a', channelId: 'c', provider: 'codex', runId: 'r' },
      '/never-opened',
      new AbortController().signal,
    ),
  ).rejects.toThrow('egress unavailable')
})
