import {
  bindingReader,
  changeChannelAccess,
  linkChannel,
  presentUnauthorized,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { handleMention } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, seedFromConfig, type StoragePorts } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const logger = createLogger('silent')
const NEW = 'C0NEW'

const stores: [string, boolean, () => Promise<StoragePorts>][] = [
  [
    'sqlite',
    true,
    async () => {
      const { ports, close } = openSqliteStorage()
      onTestFinished(() => close())
      return ports
    },
  ],
  [
    'dynamodb',
    !!testEndpoint(),
    async () => {
      const { table, drop } = await openTestTable()
      onTestFinished(drop)
      return createStoragePorts(table)
    },
  ],
]

describe.each(stores)('a channel linked from the console, on %s', (_, enabled, open) => {
  async function setup() {
    const ports = await open()
    const { collaboration: roles, config: bindings } = ports
    const config = makeTestConfig()
    await seedFromConfig(bindings, config)
    await roles.consoleIdentity.recordUser(ada)
    await roles.orgRoles.seedOrgAdmins([ada.email])
    await roles.orgRoles.claimSeed(ada)
    const clock = { now: 0, down: false }
    const listBindings = () =>
      clock.down ? Promise.reject(new Error('store down')) : bindings.listBindings()
    const channels = bindingReader({ listBindings }, { now: () => clock.now, onError: () => {} })
    const publisher = new FakeConversationPublisher()
    let n = 0
    const ask = async (userId: string, channelId = NEW) => {
      const id = `${++n}.1`
      const message = makeChannelMessage({ channelId, userId, eventId: id, ts: id })
      await handleMention(
        {
          config,
          channels,
          allowlist: roles.allowlist,
          inputs: roles.inputs,
          anthropic: scriptCoordinator({
            verdict: { verdict: 'answerable', confidence: 'high' },
            answer: 'the answer',
          }),
          publisher,
          backlog: new FakeGitHubBacklogApi(),
          logger,
        },
        message,
      )
      return publisher.replies.splice(0).map(r => r.text)
    }
    const deps = {
      roles,
      bindings,
      lookups: { slack: async () => ({ status: 'found', name: 'new' }) as const },
      logger,
    }
    const link = () => linkChannel(deps, ada.id, { client: 'slack', channelId: NEW })
    const access = (userId: string, action: 'add' | 'remove') =>
      changeChannelAccess(deps, ada.id, { channelId: NEW, userId, action })
    return { ask, link, access, clock, config, bindings }
  }

  it.skipIf(!enabled)('answers its allowlist within 60 s, and nobody else', async () => {
    const { ask, link, access, clock, config, bindings } = await setup()
    expect(await ask('U1')).toEqual([])
    expect((await link()).status).toBe('linked')
    clock.now = 60_000
    expect(await ask('U1')).toEqual([presentUnauthorized()])
    await access('U1', 'add')
    expect(await ask('U1')).toEqual(['the answer'])
    expect(await ask('U2')).toEqual([presentUnauthorized()])
    await seedFromConfig(bindings, config)
    clock.now = 120_000
    expect(await ask('U1')).toEqual(['the answer'])
    await access('U1', 'remove')
    expect(await ask('U1')).toEqual([presentUnauthorized()])
    expect(await ask('U1', 'C0NEVER')).toEqual([])
  })

  it.skipIf(!enabled)('is ignored while the store cannot be read', async () => {
    const { ask, link, access, clock } = await setup()
    await link()
    await access('U1', 'add')
    clock.down = true
    expect(await ask('U1')).toEqual([])
    clock.down = false
    expect(await ask('U1')).toEqual(['the answer'])
  })
})
