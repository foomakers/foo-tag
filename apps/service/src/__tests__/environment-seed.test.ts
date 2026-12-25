import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { recordingLogger } from '@learnn/session/test-utils'
import type { StoragePorts } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { environmentDeps } from '../environments.js'

afterEach(() => vi.unstubAllEnvs())

const config = makeTestConfig()

function storage() {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  return ports
}

async function boot(ports: StoragePorts, provider?: string, overrides?: string) {
  vi.stubEnv('SANDBOX_PROVIDER', provider)
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', overrides)
  await compose(config, recordingLogger().logger, routeChat({}), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: {
      skills: { runnable: [], errors: [] },
      executor: { run: async () => ({}) as never },
    },
    recovery: false,
  })
}

it('seeds the environments from the sandbox configuration at startup', async () => {
  const ports = storage()
  await boot(ports, 'managed-agents', '{"C9":"docker-pi"}')
  const environments = await ports.config.listEnvironments()
  expect(environments.map(e => [e.agent, e.provider, e.model])).toEqual([
    ['managed-agents', 'anthropic', config.anthropic.model],
    ['pi', 'anthropic', config.anthropic.model],
  ])
  const [managed, pi] = environments
  expect(await ports.config.getOrgDefaultEnvironment()).toBe(managed?.id)
  expect(await ports.config.listChannelDefaults()).toEqual([
    { channelId: 'C9', environmentId: pi?.id },
  ])
  const { rules, findSecret } = environmentDeps(config, ports.config)
  const { check } = await rules()
  for (const e of environments) {
    expect(findSecret(e)).toBeUndefined()
    expect(check(e)).toBeUndefined()
  }
})

it('a later start with another configuration changes nothing', async () => {
  const ports = storage()
  await boot(ports, 'managed-agents')
  const [seeded] = await ports.config.listEnvironments()
  await ports.config.putEnvironment({ ...seeded!, name: 'Mine' })
  await boot(ports, 'docker-pi', '{"C9":"managed-agents"}')
  expect(await ports.config.listEnvironments()).toEqual([{ ...seeded, name: 'Mine' }])
  expect(await ports.config.getOrgDefaultEnvironment()).toBe(seeded?.id)
  expect(await ports.config.listChannelDefaults()).toEqual([])
})

it.each([
  ['no sandbox provider', undefined, undefined],
  ['an unknown provider', 'vm', undefined],
  ['malformed overrides', 'docker-pi', 'nope'],
])('starts without a seed with %s', async (_, provider, overrides) => {
  const ports = storage()
  await boot(ports, provider, overrides)
  expect(await ports.config.listEnvironments()).toEqual([])
})
