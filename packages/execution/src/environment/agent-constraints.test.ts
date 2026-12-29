import {
  environmentItemSchema,
  sandboxProviderOf,
  type ProviderId,
  type ProviderSettings,
} from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { agentChoices, checkAgentConstraints } from './agent-constraints.js'
import { subscriptionIds } from './subscriptions.js'

const settings: ProviderSettings = {
  models: [
    { id: 'claude-x', provider: 'anthropic' },
    { id: 'claude-y', provider: 'anthropic' },
    { id: 'gpt-x', provider: 'openai', inputLimit: 1000 },
    { id: 'router-x', provider: 'openrouter', inputLimit: 1000 },
  ],
  defaultModel: 'claude-x',
}
const access = (...on: ProviderId[]) => ({ settings, isOn: (p: ProviderId) => on.includes(p) })
const all = access('anthropic', 'openai', 'openrouter')

const anthropic = { provider: 'anthropic', models: ['claude-x', 'claude-y'] }
const openai = { provider: 'openai', models: ['gpt-x'] }
const openrouter = { provider: 'openrouter', models: ['router-x'] }

describe('OpenCode Go environments', () => {
  const subscription = { id: subscriptionIds[0], on: true, models: ['glm', 'kimi'] }
  const active = { ...access('anthropic'), subscription }
  const environment = { agent: 'pi', provider: subscription.id, model: 'glm' } as const

  it('offers pi the active subscription alongside enabled API providers', () => {
    expect(agentChoices('pi', active)).toEqual([
      anthropic,
      { provider: subscription.id, models: subscription.models },
    ])
    expect(checkAgentConstraints(environment, active)).toBeUndefined()
  })

  it('refuses models outside the subscription even if available through an API', () => {
    expect(checkAgentConstraints({ ...environment, model: 'claude-x' }, active)).toEqual({
      field: 'model',
      allowed: subscription.models,
    })
  })

  it.each(['managed-agents', 'claude-code'] as const)('lists only Anthropic for %s', agent => {
    expect(checkAgentConstraints({ ...environment, agent }, active)).toEqual({
      field: 'provider',
      allowed: ['anthropic'],
    })
  })

  it.each([
    ['absent', access('anthropic')],
    ['off', { ...active, subscription: { ...subscription, on: false } }],
  ] as const)('flags the environment invalid when the subscription is %s', (_state, providers) => {
    expect(checkAgentConstraints(environment, providers)).toEqual({
      field: 'provider',
      allowed: ['anthropic'],
    })
  })
})

describe('agentChoices', () => {
  it('routes Claude Code through Docker with only an enabled Anthropic provider', () => {
    const input = {
      id: 'cc',
      name: 'Claude Code',
      agent: 'claude-code',
      provider: 'anthropic',
      model: 'claude-x',
    }
    expect(environmentItemSchema.safeParse(input).success).toBe(true)
    expect(sandboxProviderOf['claude-code']).toBe('docker-pi')
    expect(agentChoices('claude-code', all)).toEqual([anthropic])
    expect(agentChoices('claude-code', access('openai', 'openrouter'))).toEqual([])
  })

  it('offers Managed Agents only Anthropic', () => {
    expect(agentChoices('managed-agents', all)).toEqual([anthropic])
  })

  it('offers Pi every provider that is on', () => {
    expect(agentChoices('pi', all)).toEqual([anthropic, openai, openrouter])
    expect(agentChoices('pi', access('anthropic', 'openrouter'))).toEqual([anthropic, openrouter])
  })
})

describe('checkAgentConstraints', () => {
  it.each([
    ['claude-code', 'anthropic', 'claude-x'],
    ['managed-agents', 'anthropic', 'claude-x'],
    ['pi', 'anthropic', 'claude-y'],
    ['pi', 'openai', 'gpt-x'],
    ['pi', 'openrouter', 'router-x'],
  ] as const)('accepts %s on %s with %s', (agent, provider, model) => {
    expect(checkAgentConstraints({ agent, provider, model }, all)).toBeUndefined()
  })

  it.each([
    ['claude-code', 'openai', 'gpt-x'],
    ['claude-code', 'openrouter', 'router-x'],
    ['managed-agents', 'openai', 'gpt-x'],
    ['managed-agents', 'openrouter', 'router-x'],
  ] as const)('refuses %s on %s', (agent, provider, model) => {
    expect(checkAgentConstraints({ agent, provider, model }, all)).toEqual({
      field: 'provider',
      allowed: ['anthropic'],
    })
  })

  it('refuses a provider that is off, listing the ones on', () => {
    const environment = { agent: 'pi', provider: 'openai', model: 'gpt-x' } as const
    expect(checkAgentConstraints(environment, access('anthropic', 'openrouter'))).toEqual({
      field: 'provider',
      allowed: ['anthropic', 'openrouter'],
    })
  })

  it.each([
    ['claude-code', 'anthropic', 'nope', anthropic.models],
    ['managed-agents', 'anthropic', 'nope', anthropic.models],
    ['managed-agents', 'anthropic', 'gpt-x', anthropic.models],
    ['pi', 'openai', 'claude-x', openai.models],
    ['pi', 'openrouter', 'nope', openrouter.models],
  ] as const)('refuses %s on %s with model %s', (agent, provider, model, allowed) => {
    expect(checkAgentConstraints({ agent, provider, model }, all)).toEqual({
      field: 'model',
      allowed,
    })
  })
})
