import { createHmac } from 'node:crypto'
import { createLogger, type StoragePorts } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createIngressHandler } from '../ingress.js'
import type { QueueEnvelope } from '../queue.js'

const START = 1_700_000_000_000
const fresh = { FOO_TAG_CHANNELS: JSON.stringify([{ channelId: 'C1' }]) }
const configured = {
  ...fresh,
  SLACK_BOT_TOKEN: 'xoxb-env',
  SLACK_APP_TOKEN: 'xapp-env',
  SLACK_SIGNING_SECRET: 'env-signing',
  SLACK_BOT_USER_ID: 'UENV',
  SLACK_BOT_NAME: 'env',
  ANTHROPIC_API_KEY: 'sk-env',
  ANTHROPIC_MODEL: 'claude-x',
}
const challenge = JSON.stringify({ type: 'url_verification', challenge: 'abc' })
const mention = (bot: string) =>
  JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: `Ev-${bot}`,
    event: { type: 'app_mention', channel: 'C1', user: 'U1', text: `<@${bot}> hi`, ts: '1.1' },
  })

const adapters: [string, boolean, () => Promise<StoragePorts>][] = [
  ['SQLite', false, async () => openSqliteStorage().ports],
  [
    'DynamoDB',
    !testEndpoint(),
    async () => {
      const t = await openTestTable()
      onTestFinished(() => t.drop())
      return createStoragePorts(t.table)
    },
  ],
]

/** The deployed handler: the queue, the clock and the secrets service are fakes. */
function setup(ports: StoragePorts, environment: Record<string, string> = fresh) {
  const keys = new InMemorySecrets()
  const sent: QueueEnvelope[] = []
  const lines: string[] = []
  const clock = { now: START }
  const handler = createIngressHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(environment) },
      openPorts: async () => ports,
    },
    {
      keys,
      queue: { send: async e => void sent.push(e) },
      now: () => clock.now,
      logger: createLogger('trace', { write: line => void lines.push(line) }),
    },
  )
  const send = (secret: string, body: string) => {
    const at = Math.floor(clock.now / 1000)
    const digest = createHmac('sha256', secret).update(`v0:${at}:${body}`).digest('hex')
    return handler({
      body,
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': `${at}`,
        'x-slack-signature': `v0=${digest}`,
      },
    })
  }
  const save = async (label: string) =>
    ports.config.putWorkspace({
      client: 'slack',
      botUserId: `U${label.toUpperCase()}`,
      botName: label,
      access: {
        botTokenRef: await keys.put('slack/bot-token', `xoxb-${label}`),
        signingSecretRef: await keys.put('slack/signing-secret', `${label}-signing`),
      },
    })
  return { handler, send, save, sent, clock, lines, keys }
}

describe.each(adapters)('ingress with no chat client on %s (AC3)', (_, skip, open) => {
  it.skipIf(skip)('refuses every request, then accepts once the tokens are saved', async () => {
    const { handler, send, save, sent, lines } = setup(await open())
    expect((await send('', challenge)).statusCode).toBe(503)
    expect((await send('any', mention('UNEW'))).statusCode).toBe(503)
    expect((await handler({ body: challenge, headers: {} })).statusCode).toBe(503)
    expect(sent).toEqual([])

    await save('new')
    const verified = await send('new-signing', challenge)
    expect([verified.statusCode, JSON.parse(verified.body)]).toEqual([200, { challenge: 'abc' }])
    expect((await send('new-signing', mention('UNEW'))).statusCode).toBe(200)
    expect(sent.map(e => e.deduplicationId)).toEqual(['Ev-UNEW'])
    expect((await send('wrong', challenge)).statusCode).toBe(401)
    expect(lines.join('')).not.toContain('new-signing')
  })
})

describe('ingress connection in force', () => {
  const open = async () => openSqliteStorage().ports

  it('serves an installation configured by the environment as before', async () => {
    const { send, sent } = setup(await open(), configured)
    expect((await send('env-signing', mention('UENV'))).statusCode).toBe(200)
    expect(sent).toHaveLength(1)
  })

  it('prefers the console over the environment, within 60 seconds', async () => {
    const { send, save, clock } = setup(await open(), configured)
    await send('env-signing', challenge)
    await save('new')
    clock.now += 60_000
    expect((await send('env-signing', challenge)).statusCode).toBe(401)
    expect((await send('new-signing', challenge)).statusCode).toBe(200)
  })

  it('takes a replaced signing secret within 60 seconds', async () => {
    const { send, save, clock } = setup(await open())
    await save('one')
    await send('one-signing', challenge)
    await save('two')
    clock.now += 60_000
    expect((await send('one-signing', challenge)).statusCode).toBe(401)
    expect((await send('two-signing', challenge)).statusCode).toBe(200)
  })
})
