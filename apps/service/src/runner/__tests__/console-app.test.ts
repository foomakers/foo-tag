import { saveGitHubApp } from '@learnn/connectors'
import { appKey, FakeGitHubApp } from '@learnn/connectors/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { FakeConversationPublisher } from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { FakeTelegram } from '@learnn/telegram/test-utils'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { Chat } from '../../chat.js'
import type { ComposeOptions } from '../../compose.js'
import { cloneUrlFor } from '../../github-access.js'
import type { LoopDeps } from '../loop.js'
import { main } from '../main.js'

const secrets = new InMemorySecrets()
const config = makeTestConfig({
  github: { token: 'legacy-read' },
  telegram: { botToken: '1:t', botUserId: '1', botName: 'foo_tag_bot' },
})
let ports: ReturnType<typeof sqlitePorts>
let composed: ComposeOptions
let chat: Chat
let execute: LoopDeps['execute']
vi.mock('@learnn/slack', async original => ({
  ...(await original<typeof import('@learnn/slack')>()),
  createSlackWebClients: () => ({
    publisher: new FakeConversationPublisher(),
    progress: recordingProgress().progress,
  }),
}))
vi.mock('../../lambda/bootstrap.js', () => ({
  createBootstrap: () => async () => ({ config, ports, env: { CRM_KEY: 'from-ssm' } }),
  ssmSecrets: () => ({}),
}))
vi.mock('../../lambda/ssm-secrets.js', () => ({
  KEYS_PATH_ENV: 'KEYS_PATH',
  ssmKeys: () => secrets,
}))
vi.mock('../../compose.js', () => ({
  compose: async (...args: [unknown, unknown, Chat, ComposeOptions]) => {
    chat = args[2]
    composed = args[3]
    return { jobControl: {} }
  },
}))
vi.mock('../../lambda/runner-aws.js', () => ({ sqsRunQueue: () => ({}) }))
vi.mock('../drain.js', () => ({ dynamoDrainMarkerFromEnv: () => ({ clear: async () => {} }) }))
vi.mock('../stop.js', () => ({ dynamoStopStoreFromEnv: () => ({}) }))
vi.mock('../loop.js', () => ({
  runLoop: async (deps: LoopDeps) => {
    execute = deps.execute
  },
}))

afterEach(() => vi.unstubAllGlobals())

it('clones with the App saved in the console while the runner is up (AC4)', async () => {
  const key = appKey()
  const github = new FakeGitHubApp([
    { id: '81042', name: 'Atlante Demo', slug: 'atlante-demo', keys: { key } },
  ])
  github.repositories['officina-demo/catalogo'] = 'installed'
  vi.stubGlobal('fetch', github.fetch)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  ports = sqlitePorts(db)
  await main({ RUNNER_QUEUE_URL: 'https://sqs.example/runner', KEYS_PATH: '/foo-tag/test/keys' })
  const source = composed.githubTokens
  if (!source) throw new Error('the runner composed without a credential source')
  const clone = cloneUrlFor(config, source)
  expect(await clone('officina-demo/catalogo')).toContain('x-access-token:legacy-read@')
  const { logger } = recordingLogger()
  await saveGitHubApp({ config: ports.config, secrets, logger }, 'g-1', {
    appId: '81042',
    privateKey: key.privateKey,
  })
  expect(await clone('officina-demo/catalogo')).toContain('x-access-token:ghs_81042_key_')
})

it('reads Connector keys from the settings of the stack, not from its own environment', async () => {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  ports = sqlitePorts(db)
  await main({ RUNNER_QUEUE_URL: 'https://sqs.example/runner' })
  expect(composed.connectorKey?.('CRM_KEY')).toBe('from-ssm')
})

it('posts EC2 progress and refusals to the originating Telegram thread', async () => {
  const telegram = new FakeTelegram()
  const fetch = vi.fn(telegram.fetch)
  vi.stubGlobal('fetch', fetch)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  ports = sqlitePorts(db)
  await main({ RUNNER_QUEUE_URL: 'https://sqs.example/runner' })
  const target = { channelId: '-1001', threadTs: '7' }
  await expect(chat.progress.open(target, 'Working')).resolves.toBe('1000')
  await execute({
    id: 'r1',
    teamId: 'telegram',
    threadTs: target.threadTs,
    conversation: { channelId: target.channelId, repo: 'org/repo', prompt: 'go' },
  })

  expect(telegram.calls.map(call => call.method)).toEqual(['sendMessage', 'sendMessage'])
  for (const { params } of telegram.calls) {
    expect(params).toMatchObject({
      chat_id: target.channelId,
      reply_parameters: { message_id: 7 },
    })
  }
})
