import { describe, expect, it } from 'vitest'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { run } from '../index.js'

const budget = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  run(['budget', ...args], { env, fetch: async () => ({ status: 200, json: async () => ({}) }) })

describe('agent budget storage', () => {
  it('names the missing table variable instead of writing SQLite', async () => {
    const r = await budget({ STORAGE: 'dynamodb' }, 'set-tariff', 'm', '3', '15')
    expect(r.code).toBe(1)
    expect(r.output).toContain('DYNAMODB_TABLE')
  })

  it('refuses an unknown STORAGE', async () => {
    const r = await budget({ STORAGE: 'redis' }, 'show')
    expect(r.code).toBe(1)
    expect(r.output).toContain('STORAGE must be')
  })

  it.skipIf(!testEndpoint())(
    'writes tariffs and caps to the DynamoDB table',
    async () => {
      const t = await openTestTable()
      try {
        const env = {
          ANTHROPIC_API_KEY: 'sk-secret',
          ANTHROPIC_MODEL: 'm',
          SANDBOX_PROVIDER: 'managed-agents',
          SLACK_BOT_TOKEN: 'xoxb-secret',
          SLACK_APP_TOKEN: 'xapp-secret',
          SLACK_SIGNING_SECRET: 'sign-secret',
          SLACK_BOT_USER_ID: 'U1',
          SLACK_BOT_NAME: 'bot',
          FOO_TAG_CHANNEL_ID: 'C1',
          FOO_TAG_REPO: 'org/repo',
          GITHUB_TOKEN: 'ghp-secret',
          DB_PATH: ':memory:',
          STORAGE: 'dynamodb',
          DYNAMODB_TABLE: t.table.name,
          DYNAMODB_ENDPOINT: testEndpoint(),
        }
        const { session } = createStoragePorts(t.table)
        expect((await budget(env, 'set-tariff', 'new-model', '3', '15')).code).toBe(0)
        expect(await session.getTariff('new-model')).toEqual({
          inputMicroPerToken: 3,
          outputMicroPerToken: 15,
        })
        expect((await budget(env, 'set-cap', 'openai', '50000000')).code).toBe(0)
        expect(await session.getProviderCaps()).toEqual({ openai: 50_000_000 })
        expect((await budget(env, 'unset-cap', 'openai')).code).toBe(0)
        expect(await session.getProviderCaps()).toEqual({})
        expect((await budget(env, 'set-tariff', 'new-model', '1.5', '15')).code).toBe(2)
      } finally {
        await t.drop()
      }
    },
    20_000,
  )
})
