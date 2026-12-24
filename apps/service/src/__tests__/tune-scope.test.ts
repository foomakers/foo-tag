import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { tuneScopes } from '../tune-scope.js'

it('offers the models the console saved, not only the environment ones', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const config = makeTestConfig({
    channels: [{ channelId: 'C1', platform: 'slack', connectors: [] }] as never,
  })
  const saved = {
    models: [{ id: 'gpt-saved', provider: 'openai' as const, inputLimit: 1000 }],
    defaultModel: 'gpt-saved',
    access: {
      openai: {
        on: true,
        keyRef: await new InMemorySecrets().put('provider/openai', 'k'),
        keyHint: 'abcd',
      },
    },
  }
  await ports.config.putProviderSettings(saved)
  const scope = await tuneScopes(config, ports.config)('C1')
  expect(scope?.models).toEqual(['gpt-saved'])
})

it('offers the Connectors of the channels the console saved, not the environment ones (R5)', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const config = makeTestConfig({
    channels: [{ channelId: 'C1', platform: 'slack', connectors: ['linear', 'bound'] }] as never,
  })
  const saved = { url: 'https://mcp.example.com/mcp', keyRef: 'KEY', readTools: ['get'] }
  await ports.config.putConnector({ ...saved, id: 'crm', channels: ['C1'] })
  await ports.config.putConnector({ ...saved, id: 'linear', channels: [] })
  await ports.config.putConnector({ ...saved, id: 'bound' })
  const scope = await tuneScopes(config, ports.config)('C1')
  expect([...(scope?.connectors ?? [])].sort()).toEqual(['bound', 'crm'])
})
