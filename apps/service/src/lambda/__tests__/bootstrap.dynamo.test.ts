import { describe, expect, it } from 'vitest'
import { createBootstrap, PARAMETER_ENV } from '../bootstrap.js'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'

const secrets = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign',
  SLACK_BOT_USER_ID: 'UBOT',
  SLACK_BOT_NAME: 'tag',
  ANTHROPIC_API_KEY: 'sk-1',
  ANTHROPIC_MODEL: 'claude-x',
  LEARNN_TAG_CHANNEL_ID: 'C1',
  LEARNN_TAG_REPO: 'o/r',
  LEARNN_TAG_ALLOWLIST: 'U1',
  LEARNN_TAG_ADMINS: 'U1',
}

describe.skipIf(!testEndpoint())('bootstrap on DynamoDB Local', () => {
  it('seeds workspace and bindings, idempotently across cold starts', async () => {
    const t = await openTestTable()
    try {
      const boot = () =>
        createBootstrap({
          env: {
            [PARAMETER_ENV]: '/p',
            DYNAMODB_TABLE: t.config.table,
            ...(t.config.endpoint && { DYNAMODB_ENDPOINT: t.config.endpoint }),
          },
          secrets: { read: async () => JSON.stringify(secrets) },
        })()
      const first = await boot()
      await boot()
      expect(await first.ports.config.getBinding('C1')).toMatchObject({ repo: 'o/r' })
      expect(await first.ports.config.getWorkspace('slack')).toMatchObject({ botUserId: 'UBOT' })
      expect(await first.ports.config.listBindings()).toHaveLength(1)
    } finally {
      await t.drop()
    }
  })
})
