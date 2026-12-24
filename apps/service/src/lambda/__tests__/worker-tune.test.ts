import { describe, expect, it } from 'vitest'
import type { SQSEvent } from 'aws-lambda'
import { issueTuneLink, type TuneSave } from '@learnn/collaboration'
import { plainText, type ProviderSettings } from '@learnn/shared'
import { FakeConversationPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../../chat.js'
import { compose } from '../../compose.js'
import type { QueueMessage } from '../queue.js'
import { createWorker } from '../worker.js'

const link = {
  signingKey: 'k'.repeat(32),
  consoleUrl: 'https://console.example',
  ttlMs: 600_000,
}
const providers: ProviderSettings = {
  models: [
    { id: 'claude-a', provider: 'anthropic', effort: true },
    { id: 'claude-b', provider: 'anthropic', effort: true },
    { id: 'gpt-off', provider: 'openai', inputLimit: 1000 },
  ],
  defaultModel: 'claude-a',
}
const ada = { id: 'g-1', email: 'ada@example.com' }

async function setup(teamId: string, channelId: string) {
  const { ports } = openSqliteStorage()
  const { identityLinks, threadSettings } = ports.collaboration
  const user = { teamId, userId: 'U1' }
  await identityLinks.link({ user, generation: 0, account: ada })
  const slack = new FakeConversationPublisher()
  const telegram = new FakeConversationPublisher()
  const { progress } = recordingProgress()
  const { logger, ...logs } = recordingLogger()
  const chat = routeChat({
    slack: { publisher: slack, progress },
    telegram: { publisher: telegram, progress },
  } as never)
  const core = await compose(
    makeTestConfig({
      link,
      providers,
      channels: [{ channelId, allowlist: ['U1'], admins: [] }],
    }),
    logger,
    chat,
    {
      storage: () => ({ ports, dataDir: '/tmp' }),
      recovery: false,
      runtime: () => ({
        skills: { runnable: [], errors: [] },
        executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
      }),
    },
  )
  const worker = createWorker({ ...core, rawEvents: ports.slack.rawEvents, chat, logger })
  const thread = { teamId, channelId, threadTs: '1.0' }
  const url = await issueTuneLink({ store: identityLinks, config: link }, { ...user, ...thread })
  const token = url?.split('#')[1] ?? ''
  const save = (model: string, accountId = ada.id): TuneSave => ({
    id: 's-1',
    token,
    accountId,
    acceptedAt: Date.now(),
    values: { model, effort: null, connectors: null },
  })
  const deliver = (message: QueueMessage) =>
    worker({ Records: [{ body: JSON.stringify(message) }] } as SQSEvent, {
      getRemainingTimeInMillis: () => 600_000,
    })
  const saved = () => threadSettings.getThreadSettings(thread)
  return { save, token, deliver, saved, slack, telegram, logs }
}

describe('worker: a Tune save (AC3, AC4)', () => {
  it.each([
    ['slack', 'T1', 'C1'],
    ['telegram', 'telegram', '-1001'],
  ] as const)('applies it once and notes it on %s', async (client, teamId, channelId) => {
    const { save, deliver, saved, ...chat } = await setup(teamId, channelId)
    const message: QueueMessage = { kind: 'tune', save: save('claude-b') }
    await deliver(message)
    await deliver(message)
    expect(await saved()).toEqual({ model: 'claude-b' })
    const { replies } = chat[client]
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ channelId, threadTs: '1.0' })
    expect(plainText(replies[0]?.text ?? '')).toMatch(/^@U1 .*\nModel: `claude-a` .* → `claude-b`$/)
  })

  it.each([
    ['a model whose provider is off', 'gpt-off', ada.id],
    ['another account', 'claude-b', 'g-2'],
  ])('refuses %s in silence, logging no token', async (_, model, accountId) => {
    const { save, token, deliver, saved, slack, logs } = await setup('T1', 'C1')
    await deliver({ kind: 'tune', save: save(model, accountId) })
    expect(await saved()).toEqual({})
    expect(slack.replies).toEqual([])
    expect(JSON.stringify(logs)).toContain('tune.refused')
    expect(JSON.stringify(logs)).not.toContain(token)
  })
})
