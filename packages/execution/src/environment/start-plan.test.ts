import type { EnvironmentItem, ProviderId, ProviderSettings } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { planSandboxStart } from './start-plan.js'

const settings: ProviderSettings = {
  models: [
    { id: 'claude-x', provider: 'anthropic', effort: true },
    { id: 'claude-y', provider: 'anthropic' },
    { id: 'gpt-x', provider: 'openai', inputLimit: 1000, effort: true },
  ],
  defaultModel: 'claude-x',
}
const access = (...on: ProviderId[]) => ({ settings, isOn: (p: ProviderId) => on.includes(p) })

const managed: EnvironmentItem = {
  id: 'e1',
  name: 'Claude',
  agent: 'managed-agents',
  provider: 'anthropic',
  model: 'claude-x',
  effort: 'low',
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
}
const pi: EnvironmentItem = { ...managed, id: 'e2', name: 'Pi', agent: 'pi' }

const plan = (over: Partial<Parameters<typeof planSandboxStart>[0]> = {}) =>
  planSandboxStart({
    environment: managed,
    thread: {},
    access: access('anthropic', 'openai'),
    agents: ['pi', 'managed-agents'],
    legacy: () => 'docker-pi',
    ...over,
  })

describe('planSandboxStart', () => {
  describe('OpenCode Go', () => {
    const environment = { ...pi, provider: 'opencode-go', model: 'glm' } as const
    const subscription = { id: environment.provider, on: true, models: ['glm', 'gpt-x'] }
    const input = { environment, access: { ...access('openai'), subscription } }

    it('uses the subscription model selected by the environment', () => {
      expect(plan(input)).toMatchObject({
        ok: true,
        provider: 'docker-pi',
        snapshot: { agent: 'pi', provider: 'opencode-go', model: 'glm' },
      })
    })

    it.each(['glm', 'gpt-x'])('refuses a thread override to %s', model => {
      expect(plan({ ...input, thread: { model } })).toMatchObject({
        ok: false,
        refusal: { field: 'model', value: model },
      })
    })
  })

  it('takes agent, provider, model, effort, script and variables from the environment', () => {
    expect(plan()).toEqual({
      ok: true,
      provider: 'managed-agents',
      snapshot: {
        environmentId: 'e1',
        agent: 'managed-agents',
        provider: 'anthropic',
        model: 'claude-x',
        effort: 'low',
        setupScript: 'pnpm install',
        variables: [{ name: 'NODE_ENV', value: 'test' }],
      },
    })
    expect(plan({ environment: pi })).toMatchObject({ provider: 'docker-pi' })
  })

  it('takes the auto-stop time of pi, as saved (#165)', () => {
    expect(plan({ environment: { ...pi, autoStopMinutes: 0 } })).toMatchObject({
      snapshot: { autoStopMinutes: 0 },
    })
    const { snapshot } = plan({ environment: pi }) as { snapshot: object }
    expect(snapshot).not.toHaveProperty('autoStopMinutes')
  })

  it('prefers the model and effort of the thread', () => {
    const environment = { ...pi, provider: 'openai', model: 'gpt-x' } as const
    expect(plan({ environment, thread: { effort: 'high' } })).toMatchObject({
      snapshot: { provider: 'openai', model: 'gpt-x', effort: 'high' },
    })
    const other = plan({ thread: { model: 'claude-y', effort: 'high' } })
    expect(other).toMatchObject({ snapshot: { model: 'claude-y' } })
    expect(other).not.toHaveProperty('snapshot.effort') // claude-y takes none.
  })

  it('without an environment keeps the configured provider, with no snapshot', () => {
    expect(plan({ environment: undefined, thread: { model: 'gpt-x' } })).toEqual({
      ok: true,
      provider: 'docker-pi',
    })
  })

  it('refuses a provider that is off, a model of another provider and an agent not installed', () => {
    const refusal = (field: string, value: string, allowed: string[]) => ({
      ok: false,
      refusal: { environment: 'Claude', field, value, allowed },
    })
    expect(plan({ access: access('openai') })).toEqual(refusal('provider', 'anthropic', []))
    expect(plan({ thread: { model: 'gpt-x' } })).toEqual(
      refusal('model', 'gpt-x', ['claude-x', 'claude-y']),
    )
    expect(plan({ agents: ['pi'] })).toEqual(refusal('agent', 'managed-agents', ['pi']))
  })

  it('keeps what a sandbox locked when the environment is edited later', () => {
    const locked = { lockedAgent: 'managed-agents', model: 'claude-x' } as const
    const edited: EnvironmentItem = { ...managed, agent: 'pi', effort: 'high' }
    const next = plan({ environment: edited, thread: locked })
    expect(next).toMatchObject({ provider: 'managed-agents', snapshot: { model: 'claude-x' } })
    expect(next).not.toHaveProperty('snapshot.effort')
  })
})
