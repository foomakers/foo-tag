import { expect, it } from 'vitest'
import { parsePersonalBrokerPolicy } from './personal-broker-policy.js'

const image = 'sha256:' + 'a'.repeat(64)
const policy = {
  version: 1,
  privateRoot: '/var/lib/foo-tag-personal/custody',
  channelStateRoot: '/var/lib/foo-tag-personal/journal',
  nativeImage: image,
  channels: [
    {
      teamId: 'T1',
      channelId: 'C1',
      repo: 'org/repo',
      workspaceDir: '/workspace/c1',
      workspaceImage: image,
    },
  ],
  claude: {
    binary: '/usr/local/bin/claude',
    model: 'sonnet',
    approvalReference: 'terms-and-boundary-reviewed',
    hosts: ['api.anthropic.com'],
    members: [{ teamId: 'T1', userId: 'U1', accountId: 'A1', uid: 1002 }],
  },
}

const codex = {
  flow: 'siwc-open-source-vm',
  binary: '/usr/local/bin/codex',
  model: 'synthetic',
  hostId: 'urn:uuid:2d5302b3-8a79-4bf4-b3fe-a21a63598b7b',
  appVersion: '0.1.0',
  approvalReference: 'reviewed-open-source-vm',
  members: [
    {
      ...policy.claude.members[0],
      registration: { clientId: 'oaiapp_synthetic', accountId: 'synthetic-subject' },
    },
  ],
}

it('loads only explicit hosted Claude settings and channel workspace bindings', () => {
  expect(parsePersonalBrokerPolicy(policy).enabled).toBe(false)
  expect(parsePersonalBrokerPolicy({ ...policy, enabled: false }).enabled).toBe(false)
  const enabled = { ...policy, enabled: true }
  expect(parsePersonalBrokerPolicy(enabled)).toEqual(enabled)
  const sealed: Partial<typeof policy> = { ...policy }
  delete sealed.claude
  expect(parsePersonalBrokerPolicy(sealed)).toEqual({ ...sealed, enabled: false })
})

it('requires a provider approval reference and a bound registration for the OSS VM route', () => {
  expect(parsePersonalBrokerPolicy({ ...policy, codex }).enabled).toBe(false)
  expect(parsePersonalBrokerPolicy({ ...policy, codex, enabled: true }).codex).toEqual(codex)
})

it.each([
  { ...policy, codex: { approvalReference: 'unverified' } },
  { ...policy, codex: { ...codex, approvalReference: '' } },
  { ...policy, codex: { ...codex, flow: 'device-code' } },
  { ...policy, codex: { ...codex, hostId: 'shared-email' } },
  { ...policy, codex: { ...codex, members: [{ ...codex.members[0], userId: 'another-user' }] } },
  { ...policy, codex: { ...codex, members: [codex.members[0], codex.members[0]] } },
  { ...policy, enabled: 'true' },
  { ...policy, nativeImage: 'latest' },
  { ...policy, privateRoot: '/workspace/../custody' },
  { ...policy, claude: { ...policy.claude, approvalReference: '' } },
  { ...policy, claude: { ...policy.claude, hosts: [] } },
  { ...policy, claude: { ...policy.claude, members: [{ ...policy.claude.members[0], uid: 0 }] } },
  { ...policy, claude: { ...policy.claude, accessToken: 'synthetic' } },
])('rejects unsafe policy and unsupported hosted Codex auth', value => {
  expect(() => parsePersonalBrokerPolicy(value)).toThrow('Personal broker policy refused')
})
