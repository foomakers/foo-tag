import { expect, it } from 'vitest'
import { verifiedPersonalMember } from '@learnn/collaboration'
import {
  maxPolicyLifetime,
  parseMemberPolicy,
  policyMemberStores,
} from './member-session-policy.js'
const now = 1000
const image = 'sha256:' + 'a'.repeat(64)
const fixture = () => ({
  version: 1,
  enabled: true,
  topology: 'member-owned-local',
  expiresAt: now + maxPolicyLifetime,
  identity: { uid: 501, teamId: 't', userId: 'u', channelId: 'c', accountId: 'a', generation: 7 },
  privateRoot: '/private/member',
  workspaceDir: '/repo',
  workspaceImage: image,
  providers: {
    'claude-code': {
      binary: '/usr/local/bin/claude',
      image,
      model: 'model',
      approvalReference: 'reviewed-policy-123',
      hosts: ['api.anthropic.com'],
    },
  },
})
it('requires an explicit restricted topology, immutable images, approved provider and short expiry', () => {
  const base = fixture()
  expect(parseMemberPolicy(base, now)).toEqual(base)
  for (const value of [
    { ...base, topology: 'shared' },
    { ...base, expiresAt: now },
    { ...base, expiresAt: now + maxPolicyLifetime + 1 },
    { ...base, workspaceImage: 'latest' },
    { ...base, privateRoot: '../home' },
    { ...base, identity: { ...base.identity, uid: 0 } },
    { ...base, providers: {} },
    {
      ...base,
      providers: { 'claude-code': { ...base.providers['claude-code'], approvalReference: '' } },
    },
    {
      ...base,
      providers: { 'claude-code': { ...base.providers['claude-code'], hosts: ['*.example.org'] } },
    },
    { ...base, apiKey: 'not-allowed' },
  ])
    expect(() => parseMemberPolicy(value, now)).toThrow('Member policy refused')
})
it('exports just the verified link scope and fails closed when the provisioned policy expires or is revoked', async () => {
  const policy = parseMemberPolicy(fixture(), now)
  let current = true
  const stores = policyMemberStores(policy, async () => current)
  const member = { user: { teamId: 't', userId: 'u' }, channelId: 'c', accountId: 'a' }
  expect(await verifiedPersonalMember(stores, member)).toBe(7)
  expect(
    await verifiedPersonalMember(stores, { ...member, user: { teamId: 't', userId: 'different' } }),
  ).toBeUndefined()
  expect(
    await verifiedPersonalMember(stores, { ...member, accountId: 'different' }),
  ).toBeUndefined()
  expect(
    await verifiedPersonalMember(stores, { ...member, channelId: 'other-channel' }),
  ).toBeUndefined()
  current = false
  expect(await verifiedPersonalMember(stores, member)).toBeUndefined()
})

it.each([undefined, false])('defaults to disabled member access for %s', async enabled => {
  const config: Partial<ReturnType<typeof fixture>> = fixture()
  if (enabled === undefined) delete config.enabled
  else config.enabled = enabled
  const policy = parseMemberPolicy(config, now)
  expect(policy.enabled).toBe(false)
  const stores = policyMemberStores(policy, async () => true)
  const member = { user: { teamId: 't', userId: 'u' }, channelId: 'c', accountId: 'a' }
  expect(await verifiedPersonalMember(stores, member)).toBeUndefined()
})
