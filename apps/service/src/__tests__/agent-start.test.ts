import { disableAgent } from '@learnn/execution'
import { FakeSkillExecutor, recordingLogger } from '@learnn/session/test-utils'
import type { EnvironmentItem } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { githubTokensFor } from '../github-access.js'
import { sandboxStarts } from '../sandbox-wiring.js'

const agent = 'claude-code'
const active = {
  id: agent,
  state: 'active',
  default: false,
  image: 'foo-claude-code:2.1.358',
} as const
const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }
const environment: EnvironmentItem = {
  id: 'web',
  name: 'Web',
  agent,
  provider: 'anthropic',
  model: 'claude-test',
  setupScript: '',
  variables: [],
}

it.each(['host', 'worker'])(
  'checks the current pin for every %s start, including locked threads',
  async host => {
    const { ports, close } = openSqliteStorage()
    onTestFinished(close)
    const config = makeTestConfig({ channels: [] })
    const { planner } = sandboxStarts(
      { config, logger: recordingLogger().logger },
      ports,
      {
        isAllowed: async () => false,
        checkout: async () => {
          throw new Error('unexpected checkout')
        },
        cloneUrl: async () => '',
      },
      {
        githubTokens: githubTokensFor(config),
        env: host === 'host' ? { PI_IMAGE: 'example/pi:1.4.0' } : {},
        ...(host === 'worker' && {
          handoff: { skill: new FakeSkillExecutor(), conversation: async () => true },
        }),
      },
    )
    await ports.config.putEnvironment(environment)
    await ports.config.setOrgDefaultEnvironment(environment.id)
    const refused = { ok: false, refusal: { field: 'agent', value: agent } }
    const old = { ...active, image: 'foo-claude-code:old' }
    await ports.config.putAgent(old, undefined)
    expect(await planner.plan(thread)).toMatchObject(refused)
    await ports.config.putAgent(active, old)
    const started = await planner.plan(thread)
    expect(started).toMatchObject({ ok: true, provider: 'docker-pi', snapshot: { agent } })
    const locked = { ...thread, threadTs: '2.0' }
    await ports.collaboration.threadSettings.lockSandbox(locked, {
      agent,
      environmentId: environment.id,
      model: environment.model,
    })
    expect(await disableAgent(ports.config, agent)).toBe(true)
    expect(await planner.plan(thread)).toMatchObject(refused)
    // Changing the environment cannot switch a locked thread to pi. Stop still reaches Docker.
    await ports.config.putEnvironment({ ...environment, agent: 'pi' })
    expect(await planner.plan(locked)).toMatchObject(refused)
    expect(await planner.providerOf(locked)).toBe('docker-pi')
    expect(await planner.plan(thread)).toMatchObject({ ok: true, snapshot: { agent: 'pi' } })
  },
)
