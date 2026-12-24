import { expect, it } from 'vitest'
import { recordingLogger } from '@learnn/session/test-utils'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

it('seeds the provider settings into the store at startup', async () => {
  const { ports, close } = openSqliteStorage()
  const providers = {
    models: [{ id: 'gpt-x', provider: 'openai' as const, inputLimit: 1000 }],
    defaultModel: 'gpt-x',
  }
  await compose(
    makeTestConfig({ openai: { apiKey: 'k' }, providers }),
    recordingLogger().logger,
    routeChat({}),
    {
      storage: () => ({ ports, dataDir: '/tmp' }),
      runtime: {
        skills: { runnable: [], errors: [] },
        executor: { run: async () => ({}) as never },
      },
      recovery: false,
    },
  )
  expect(await ports.config.getProviderSettings()).toEqual(providers)
  await close()
})
