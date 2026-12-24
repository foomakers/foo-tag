import { expect, it, onTestFinished, vi } from 'vitest'
import { setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import type { StoragePorts } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { BoltSlackPublisher, receiveEvent } from '@learnn/slack'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { createTelegramClient, createUpdateHandler } from '@learnn/telegram'
import { FakeTelegram } from '@learnn/telegram/test-utils'
import { routeChat, type ChatClients } from '../chat.js'
import { compose, type Dispatch } from '../compose.js'

const claude = makeTestConfig().anthropic.model
const question = 'What is photosynthesis?'
const { logger } = recordingLogger()

/** One chat client over its fake: `send` delivers a mention in a thread, `texts` lists the posts. */
interface Client {
  chat: ChatClients
  send: (dispatch: Dispatch, thread: number, text: string) => Promise<void>
  texts: () => string[]
}

function slackClient(ports: StoragePorts): Client {
  const posts: string[] = []
  const postMessage = async ({ text }: { text: string }) => ({ ts: String(posts.push(text)) })
  const client = { chat: { postMessage }, reactions: { add: async () => {} } }
  const publisher = new BoltSlackPublisher({ client } as never)
  let n = 100
  return {
    chat: { slack: { publisher, progress: recordingProgress().progress } },
    send: (dispatch, thread, text) =>
      receiveEvent(
        {
          rawEvents: ports.slack.rawEvents,
          botUserId: 'U_BOT',
          process: message => dispatch(message, async () => {}),
        },
        {
          teamId: 'T1',
          channelId: 'C_FOO_TAG',
          eventId: `Ev${++n}`,
          userId: 'U_HUMAN',
          text: `<@U_BOT> ${text}`,
          ts: `1700000000.000${n}`,
          threadTs: `1700000000.00000${thread}`,
        },
        async () => {},
      ),
    texts: () => posts,
  }
}

function telegramClient(ports: StoragePorts): Client {
  const fake = new FakeTelegram()
  const config = { botToken: '1:t', botUserId: '99', botName: 'bot' }
  const process = async () => {}
  const deps = { config, ...ports.telegram, logger, process, fetch: fake.fetch }
  const chat = { id: -100123 }
  let n = 100
  return {
    chat: { telegram: createTelegramClient(deps) },
    send: (dispatch, thread, text) =>
      createUpdateHandler({
        bot: config,
        threads: ports.telegram.threads,
        process: dispatch,
        acknowledge: async () => {},
      })({
        update_id: ++n,
        message: {
          message_id: n,
          chat,
          from: { id: 7 },
          text: `@bot ${text}`,
          entities: [{ type: 'mention', offset: 0, length: 4 }],
          reply_to_message: { message_id: thread, chat },
        },
      }),
    texts: () => fake.callsOf('sendMessage').map(c => String(c.params['text'])),
  }
}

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

async function setup(connect: (ports: StoragePorts) => Client) {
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
      { channelId: 'C_FOO_TAG', repo: 'o/a', allowlist: ['U_HUMAN'], admins: [] },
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
  const { chat, send, texts } = connect(ports)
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
