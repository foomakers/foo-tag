import { expect, it } from 'vitest'
import {
  personalChannelPolicy,
  personalChannelsSetting,
  personalSubscriptionsEnabledSetting,
} from './personal-channel-policy.js'

const channel = { teamId: 'T1', channelId: 'C1', providers: ['claude-code'] }
const settings = (raw: string, enabled?: string) => ({
  [personalChannelsSetting]: raw,
  [personalSubscriptionsEnabledSetting]: enabled,
})

it('keeps unconfigured deployments disabled and grants only exact channels and providers', () => {
  const empty = personalChannelPolicy({})
  expect(empty.exclusive('T1', 'C1')).toBe(false)
  expect(empty.approved('claude-code', 'T1', 'C1')).toBe(false)
  const policy = personalChannelPolicy(settings(JSON.stringify([channel]), 'true'))
  expect(policy.exclusive('T1', 'C1')).toBe(true)
  expect(policy.exclusive('', 'C1')).toBe(true)
  expect(policy.exclusive('T2', 'C1')).toBe(false)
  expect(policy.approved('claude-code', 'T1', 'C1')).toBe(true)
  expect(policy.approved('claude-code', '', 'C1')).toBe(false)
  expect(policy.approved('codex', 'T1', 'C1')).toBe(false)
})

it.each([undefined, 'false', 'TRUE', '1', ''])(
  'refuses both providers for enablement %s while retaining channel exclusivity',
  enabled => {
    const policy = personalChannelPolicy(
      settings(JSON.stringify([{ ...channel, providers: ['claude-code', 'codex'] }]), enabled),
    )
    expect(policy.exclusive('T1', 'C1')).toBe(true)
    expect(policy.approved('claude-code', 'T1', 'C1')).toBe(false)
    expect(policy.approved('codex', 'T1', 'C1')).toBe(false)
  },
)

it('keeps exclusive channels sealed even with no approved provider', () => {
  const policy = personalChannelPolicy(
    settings(JSON.stringify([{ ...channel, providers: [] }]), 'true'),
  )
  expect(policy.exclusive('T1', 'C1')).toBe(true)
  expect(policy.approved('claude-code', 'T1', 'C1')).toBe(false)
})

it.each([
  '{',
  JSON.stringify([channel, channel]),
  JSON.stringify([{ ...channel, providers: ['claude-code', 'claude-code'] }]),
  JSON.stringify([{ ...channel, providers: ['api-key'] }]),
  JSON.stringify([{ ...channel, apiKey: 'synthetic' }]),
])('refuses malformed or ambiguous policy before processing messages', raw => {
  expect(() => personalChannelPolicy(settings(raw, 'true'))).toThrow(
    'Personal channel policy refused',
  )
})

it('admits only explicitly approved hosted Codex on the exact configured channel', () => {
  const env = settings(JSON.stringify([{ ...channel, providers: ['codex'] }]), 'true')
  const policy = personalChannelPolicy(env)
  expect(policy.exclusive('T1', 'C1')).toBe(true)
  expect(policy.approved('codex', 'T1', 'C1')).toBe(false)
  const approved = personalChannelPolicy({
    ...env,
    PERSONAL_SUBSCRIPTION_CODEX_APPROVAL: 'reviewed-open-source-vm',
  })
  expect(approved.approved('codex', 'T1', 'C1')).toBe(true)
  expect(approved.approved('codex', 'T1', 'C2')).toBe(false)
  expect(approved.approved('claude-code', 'T1', 'C1')).toBe(false)
})
