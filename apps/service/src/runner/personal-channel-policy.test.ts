import { expect, it } from 'vitest'
import { personalChannelPolicy } from './personal-channel-policy.js'

const channel = { teamId: 'T1', channelId: 'C1', providers: ['claude-code'] }

it('keeps unconfigured deployments disabled and grants only exact channels and providers', () => {
  const empty = personalChannelPolicy(undefined)
  expect(empty.exclusive('T1', 'C1')).toBe(false)
  expect(empty.approved('claude-code', 'T1', 'C1')).toBe(false)
  const policy = personalChannelPolicy(JSON.stringify([channel]))
  expect(policy.exclusive('T1', 'C1')).toBe(true)
  expect(policy.exclusive('', 'C1')).toBe(true)
  expect(policy.exclusive('T2', 'C1')).toBe(false)
  expect(policy.approved('claude-code', 'T1', 'C1')).toBe(true)
  expect(policy.approved('claude-code', '', 'C1')).toBe(false)
  expect(policy.approved('codex', 'T1', 'C1')).toBe(false)
})

it('keeps exclusive channels sealed even with no approved provider', () => {
  const policy = personalChannelPolicy(JSON.stringify([{ ...channel, providers: [] }]))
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
  expect(() => personalChannelPolicy(raw)).toThrow('Personal channel policy refused')
})

it('refuses hosted Codex before queueing even if the channel policy lists it', () => {
  const policy = personalChannelPolicy(JSON.stringify([{ ...channel, providers: ['codex'] }]))
  expect(policy.exclusive('T1', 'C1')).toBe(true)
  expect(policy.approved('codex', 'T1', 'C1')).toBe(false)
})
