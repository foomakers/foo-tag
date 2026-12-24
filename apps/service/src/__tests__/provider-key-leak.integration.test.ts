import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { presentError } from '@learnn/collaboration'
import { setTariff } from '@learnn/session'
import {
  echoingFailureNames,
  echoingFailures,
  fakeModelTransport,
  isClassifyPrompt,
  leakedKeys,
  recordingLogger,
  sentinelKeys,
  sentinelProviders,
  sentKey,
  type EchoingFailure,
} from '@learnn/session/test-utils'
import { loadConfig, type ProviderId, type StoragePorts } from '@learnn/shared'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { slackClient, telegramClient } from './chat-clients.js'

const models = { anthropic: 'claude-x', openai: 'gpt-x', openrouter: 'vendor/m' }
const listed = sentinelProviders.map(id => ({
  id: models[id],
  provider: id,
  inputLimit: 1000,
  effort: true,
}))
const settings = { models: listed, defaultModel: models.anthropic }
const env = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign-1',
  SLACK_BOT_USER_ID: 'U_BOT',
  SLACK_BOT_NAME: 'bot',
  TELEGRAM_BOT_TOKEN: '1:t',
  TELEGRAM_BOT_USER_ID: '99',
  TELEGRAM_BOT_NAME: 'bot',
  ANTHROPIC_API_KEY: sentinelKeys.anthropic,
  ANTHROPIC_MODEL: models.anthropic,
  OPENAI_API_KEY: sentinelKeys.openai,
  OPENROUTER_API_KEY: sentinelKeys.openrouter,
  FOO_TAG_PROVIDERS: JSON.stringify(settings),
  FOO_TAG_CHANNELS: JSON.stringify([
    { channelId: 'C_FOO_TAG', repo: 'o/a', allowlist: ['U1HUMAN'], admins: [] },
    { channelId: '-100123', repo: 'o/a', allowlist: ['7'], admins: [] },
  ]),
  DB_PATH: ':memory:',
} satisfies NodeJS.ProcessEnv
const question = 'What is photosynthesis?'
const hosts: Record<string, ProviderId> = {
  'api.anthropic.com': 'anthropic',
  'api.openai.com': 'openai',
  'openrouter.ai': 'openrouter',
}

interface Store {
  ports: StoragePorts
  close: () => Promise<void>
  /** Every stored row or item. */
  dump: () => Promise<unknown[]>
}

/** Stored bytes read as text, so a scan sees inside them. */
const readable = (row: object) =>
  Object.values(row).map((v: unknown) =>
    v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v,
  )

function sqliteStore(): Store {
  const { db, ports, close } = openSqliteStorage()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck()
  const rows = (name: unknown) => db.prepare(`SELECT * FROM "${String(name)}"`).all() as object[]
  return { ports, close, dump: async () => tables.all().flatMap(rows).map(readable) }
}

async function dynamoStore(): Promise<Store> {
  const { table, scan, drop } = await openTestTable()
  return {
    ports: createStoragePorts(table),
    close: drop,
    dump: async () => (await scan()).map(readable),
  }
}

interface Failure {
  id: ProviderId
  name: EchoingFailure
  /** Fail the triage call instead of the answer. */
  triage?: boolean
}

interface Body {
  input?: string
  messages?: { content: string }[]
}

function scripted(triage: boolean, isAnthropic: boolean) {
  const text = triage ? '{"verdict":"answerable","confidence":"high"}' : 'The answer.'
  const usage = { input_tokens: 10, output_tokens: 2 }
  if (isAnthropic) return Response.json({ content: [{ type: 'text', text }], usage })
  const output = [{ type: 'message', content: [{ type: 'output_text', text }] }]
  return Response.json({ status: 'completed', output, usage })
}

/** The three providers: they answer unless `state.failing` says so, and record each key sent. */
function stubProviders() {
  const state: { failing?: Failure | undefined } = {}
  const sent: { id: ProviderId | undefined; key: string | undefined }[] = []
  const failed: Failure[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const id = hosts[new URL(url).hostname]
    sent.push({ id, key: sentKey(init) })
    if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    const { input, messages } = JSON.parse(String(init.body)) as Body
    const triage = isClassifyPrompt(input ?? messages?.[0]?.content ?? '')
    const { failing } = state
    if (failing && failing.id === id && Boolean(failing.triage) === triage) {
      failed.push(failing)
      const script = echoingFailures[failing.name](sentinelKeys[id])
      return fakeModelTransport(script).fetch(url, init)
    }
    return scripted(triage, messages !== undefined)
  })
  return { state, sent, failed }
}

async function start(open: () => Store | Promise<Store>) {
  const { ports, close, dump } = await open()
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    await close()
  })
  for (const model of Object.values(models))
    await setTariff(ports.session, model, { inputMicroPerToken: 1, outputMicroPerToken: 2 })
  const { logger, ...logs } = recordingLogger()
  const slack = slackClient(ports)
  const telegram = telegramClient(ports, logger)
  const chat = routeChat({ ...slack.chat, ...telegram.chat })
  const { dispatch } = await compose(loadConfig(env), logger, chat, {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: { skills: { runnable: [], errors: [] }, executor: { run: async () => ({}) as never } },
    recovery: false,
  })
  const clients = [slack, telegram].map(({ send, texts }) => ({
    texts,
    say: (thread: number, text: string) => send(dispatch, thread, text),
  }))
  return { ports, dump, logs, clients }
}

type Say = (thread: number, text: string) => Promise<void>

/** Every provider answers and fails in each way, and the settings commands run. */
async function converse(say: Say, state: ReturnType<typeof stubProviders>['state']) {
  for (const id of sentinelProviders) {
    await say(1, `model ${models[id]}`)
    await say(1, question)
    for (const name of echoingFailureNames) {
      state.failing = { id, name }
      await say(1, question)
    }
    state.failing = undefined
  }
  state.failing = { id: 'anthropic', name: '401', triage: true }
  await say(2, question)
  state.failing = undefined
  for (const command of ['effort high', 'model', 'effort']) await say(1, command)
}

async function typeKeys(say: Say) {
  for (const key of Object.values(sentinelKeys))
    for (const field of ['model', 'effort']) await say(1, `${field} ${key}`)
}

describe.each([
  { name: 'SQLite', open: sqliteStore, skip: false },
  { name: 'DynamoDB Local', open: dynamoStore, skip: !testEndpoint() },
])('provider keys on $name', ({ open, skip }) => {
  it.skipIf(skip)('reach the providers and no reply, log line or stored row', async () => {
    const { state, sent, failed } = stubProviders()
    const { ports, dump, logs, clients } = await start(open)
    for (const { say, texts } of clients) {
      await converse(say, state)
      const count = (text: string) => texts().filter(t => t.includes(text)).length
      expect(count('The answer.')).toBe(3)
      expect(count(presentError('bot'))).toBe(13)
    }
    expect(failed).toHaveLength(26)
    for (const id of sentinelProviders) {
      const keys = sent.filter(s => s.id === id).map(s => s.key)
      expect(new Set(keys)).toEqual(new Set([sentinelKeys[id]]))
    }

    expect(await ports.config.getProviderSettings()).toEqual(settings)
    const stored = await dump()
    // The dump holds the conversation and the settings, so an empty scan cannot pass.
    for (const text of [question, models.openrouter]) expect(JSON.stringify(stored)).toContain(text)
    expect(logs.records).not.toEqual([])
    expect(leakedKeys(stored)).toEqual([])
    expect(leakedKeys(logs)).toEqual([])
    expect(leakedKeys(clients.map(c => c.texts()))).toEqual([])
  })

  it.skipIf(skip)('typed as a setting are not echoed, logged or saved', async () => {
    const { sent } = stubProviders()
    const { dump, logs, clients } = await start(open)
    for (const { say, texts } of clients) {
      await typeKeys(say)
      expect(texts()).toEqual(Array(6).fill(expect.stringContaining('Not saved')))
      expect(leakedKeys(texts())).toEqual([])
    }
    expect(sent).toEqual([])
    expect(leakedKeys(logs)).toEqual([])
    // Slack's raw event log keeps each message as the member typed it; no other row may hold a key.
    const typed = (row: unknown) => JSON.stringify(row).includes('<@U_BOT> ')
    expect(leakedKeys((await dump()).filter(row => !typed(row)))).toEqual([])
  })
})

describe('loadConfig errors', () => {
  const providers = (change: object) => ({
    FOO_TAG_PROVIDERS: JSON.stringify({ ...settings, ...change }),
  })
  const [first] = listed
  it.each(
    sentinelProviders.flatMap(id => {
      const key = sentinelKeys[id]
      return [
        { name: 'a missing variable', change: { ANTHROPIC_MODEL: undefined }, at: /"model"/ },
        { name: 'a provider without its key', change: { OPENAI_API_KEY: '' }, at: /openai/ },
        {
          name: 'malformed settings',
          change: { FOO_TAG_PROVIDERS: `{"apiKey":"${key}"` },
          at: /JSON object/,
        },
        { name: 'a key field', change: providers({ apiKey: key }), at: /apiKey/ },
        {
          name: 'a key as default model',
          change: providers({ defaultModel: key }),
          at: /defaultModel/,
        },
        {
          name: 'a key as default effort',
          change: providers({ defaultEffort: key }),
          at: /defaultEffort/,
        },
        {
          name: 'a key as provider',
          change: providers({ models: [...listed, { ...first, provider: key }] }),
          at: /"provider"/,
        },
        {
          name: 'a key as model id',
          change: providers({ models: [...listed, ...[1, 2].map(() => ({ ...first, id: key }))] }),
          at: /duplicate model id/,
        },
      ].map(c => ({ ...c, id }))
    }),
  )('hide the $id key on $name', ({ change, at }) => {
    let error: unknown
    try {
      loadConfig({ ...env, ...change })
    } catch (e) {
      error = e
    }
    expect(String(error)).toMatch(at)
    expect(leakedKeys(error)).toEqual([])
  })
})
