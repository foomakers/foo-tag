import { describe, expect, it } from 'vitest'
import type { AgentId, EnvironmentItem, ProviderSettings } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { sandboxPlanner } from '../sandbox-start.js'

const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }
const settings: ProviderSettings = {
  models: [{ id: 'claude-x', provider: 'anthropic', effort: true }],
  defaultModel: 'claude-x',
}
const environment = (id: string, agent: AgentId): EnvironmentItem => ({
  ...{ id, name: `Env ${id}`, agent, provider: 'anthropic', model: 'claude-x' },
  setupScript: '',
  variables: [],
})

async function setup() {
  const { collaboration, config } = openSqliteStorage().ports
  const threads = collaboration.threadSettings
  const planner = sandboxPlanner({
    access: async () => ({ settings, isOn: () => true }),
    threads,
    channels: config,
    environments: config,
    agents: () => ['pi', 'managed-agents'],
    legacy: () => 'managed-agents',
  })
  const store = async () => {
    await config.putEnvironment(environment('org', 'managed-agents'))
    await config.putEnvironment(environment('chan', 'pi'))
    await config.putEnvironment(environment('mine', 'managed-agents'))
    await config.setOrgDefaultEnvironment('org')
  }
  return { planner, threads, config, store }
}

describe('sandboxPlanner', () => {
  it('takes the environment of the thread, else the channel, else the org', async () => {
    const { planner, threads, config, store } = await setup()
    await store()
    const used = async () => {
      const plan = await planner.plan(thread)
      return plan.ok && plan.snapshot?.environmentId
    }
    expect(await used()).toBe('org')
    await config.putChannelDefaults({ channelId: 'C1', environmentId: 'chan', model: 'ignored' })
    expect(await used()).toBe('chan')
    expect(await planner.providerOf(thread)).toBe('docker-pi')
    await threads.setThreadSettings(thread, { environmentId: 'mine', effort: 'high' })
    expect(await planner.plan(thread)).toMatchObject({
      provider: 'managed-agents',
      snapshot: { environmentId: 'mine', model: 'claude-x', effort: 'high' },
    })
  })

  it('without environments keeps the configured provider', async () => {
    const { planner } = await setup()
    expect(await planner.plan(thread)).toEqual({ ok: true, provider: 'managed-agents' })
    expect(await planner.providerOf(thread)).toBe('managed-agents')
  })

  it('refuses an environment that no longer exists, naming the ones that do', async () => {
    const { planner, threads, store } = await setup()
    await store()
    await threads.setThreadSettings(thread, { environmentId: 'gone' })
    expect(await planner.plan(thread)).toEqual({
      ok: false,
      refusal: {
        environment: 'gone',
        field: 'environment',
        value: 'gone',
        allowed: ['Env chan', 'Env mine', 'Env org'],
      },
    })
  })

  it('finds where a locked sandbox runs even when a new one could not start', async () => {
    const { planner, threads, store } = await setup()
    await store()
    await threads.lockSandbox(thread, { agent: 'pi', environmentId: 'org', model: 'claude-x' })
    await threads.setThreadSettings(thread, { model: 'gone' })
    expect(await planner.plan(thread)).toMatchObject({ ok: false, refusal: { field: 'model' } })
    expect(await planner.providerOf(thread)).toBe('docker-pi')
  })
})
