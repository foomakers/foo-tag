import { expect, it, onTestFinished, vi } from 'vitest'
import { setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import type { StoragePorts } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { slackClient, telegramClient, type Client } from './chat-clients.js'

const claude = makeTestConfig().anthropic.model
const question = 'What is photosynthesis?'
const { logger } = recordingLogger()

interface Body {
  model: string
  input?: string
  messages?: { content: string }[]
}

/** Answers both providers; returns the model of each answer request, triage excluded. */
function stubProviders() {
  const answered: string[] = []
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url).endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    const { model, input, messages } = JSON.parse(String(init.body)) as Body
    const triage = isClassifyPrompt(input ?? messages?.[0]?.content ?? '')
    if (!triage) answered.push(model)
    const text = triage ? '{"verdict":"answerable","confidence":"high"}' : 'The answer.'
    const usage = { input_tokens: 10, output_tokens: 2 }
    if (messages) return Response.json({ content: [{ type: 'text', text }], usage })
    const output = [{ type: 'message', content: [{ type: 'output_text', text }] }]
    return Response.json({ status: 'completed', output, usage })
  })
  return answered
}

async function setup(connect: (ports: StoragePorts, log: typeof logger) => Client) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    await close()
  })
  for (const model of [claude, 'gpt-x'])
    await setTariff(ports.session, model, { inputMicroPerToken: 1, outputMicroPerToken: 2 })
  const answered = stubProviders()
  const config = makeTestConfig({
    channels: [
      { channelId: 'C_FOO_TAG', repo: 'o/a', allowlist: ['U1HUMAN'], admins: [] },
      { channelId: '-100123', repo: 'o/a', allowlist: ['7'], admins: [] },
    ],
    openai: { apiKey: 'key-openai' },
    providers: {
      models: [
        { id: claude, provider: 'anthropic' },
        { id: 'gpt-x', provider: 'openai', inputLimit: 1000 },
      ],
      defaultModel: claude,
    },
  })
  const { chat, send, texts } = connect(ports, logger)
  const { dispatch } = await compose(config, logger, routeChat(chat), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: { skills: { runnable: [], errors: [] }, executor: { run: async () => ({}) as never } },
    recovery: false,
  })
  return { answered, texts, say: (thread: number, text: string) => send(dispatch, thread, text) }
}

it.each([
  { name: 'Slack', connect: slackClient },
  { name: 'Telegram', connect: telegramClient },
])('$name: `model` picks the model of the next answers in its thread only', async ({ connect }) => {
  const { answered, texts, say } = await setup(connect)
  await say(1, 'model gpt-x')
  expect(answered).toEqual([])
  expect(texts()).toEqual([expect.stringContaining('gpt-x')])
  await say(1, question)
  expect(answered).toEqual(['gpt-x'])
  await say(2, question)
  expect(answered).toEqual(['gpt-x', claude])
  await say(1, 'model default')
  expect(answered).toHaveLength(2)
  expect(texts().at(-1)).toContain(claude)
  await say(1, question)
  expect(answered).toEqual(['gpt-x', claude, claude])
  expect(texts()).toHaveLength(5)
})
