import { afterEach, expect, it, vi } from 'vitest'
import { FakeConversationPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { handler } from '../worker.js'

const slack = new FakeConversationPublisher()
let boot: unknown
vi.mock('../bootstrap.js', () => ({
  createBootstrap: () => async () => boot,
  ssmSecrets: () => ({}),
}))
vi.mock('@learnn/slack', async original => ({
  ...(await original<typeof import('@learnn/slack')>()),
  createSlackWebClients: () => ({ publisher: slack, progress: recordingProgress().progress }),
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('asks a Telegram user on Telegram: the host polls the answer (#155 AC2)', async () => {
  const config = makeTestConfig({
    telegram: { botToken: '1:t', botUserId: '1', botName: 'foo_tag_bot' },
    channels: [{ channelId: '-1001', allowlist: ['42'], admins: [] }],
  })
  boot = { config, ports: openSqliteStorage().ports }
  vi.stubEnv('QUEUE_URL', 'https://sqs.us-east-1.amazonaws.com/000000000000/test.fifo')
  vi.stubEnv('RUNNER_QUEUE_URL', undefined)
  const calls: { method: string; params: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (new URL(request.url).hostname !== 'api.telegram.org')
      return Response.json({}, { status: 404 })
    const params = (await request.json()) as Record<string, unknown>
    calls.push({ method: request.url.split('/').at(-1) ?? '', params })
    return Response.json({ ok: true, result: { message_id: 9, chat: { id: -1001 } } })
  })
  const confirmation = {
    teamId: 'telegram',
    userId: '42',
    channelId: '-1001',
    threadTs: '7',
    tokenId: 't-1',
    email: 'ada@example.com',
    expiresAt: Date.now() + 60_000,
  }
  const body = JSON.stringify({ kind: 'link-confirmation', confirmation })
  await handler(
    { Records: [{ body }] } as never,
    { getRemainingTimeInMillis: () => 600_000 } as never,
  )
  expect(calls.map(c => c.method)).toEqual(['sendMessage'])
  expect(calls[0]?.params).toMatchObject({ chat_id: '-1001' })
  expect(String(calls[0]?.params['text'])).toContain('ada@example.com')
})
