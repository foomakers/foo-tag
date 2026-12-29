import { saveConnector } from '@learnn/connectors'
import { FakeMcpServer, textResult } from '@learnn/connectors/test-utils'
import { saveProvider, setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import { cachedSecrets, SECRET_TTL_MS, type AppConfig } from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  InMemorySecrets,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const claude = makeTestConfig().anthropic.model
const URL_ = 'https://mcp.example.com/mcp'

interface Sent {
  key: string | null
  model: string
  tools: string[]
}

/** Every generation with the key and tools it carried; triage always finds the text answerable. */
function stubNetwork(mcp: FakeMcpServer) {
  const sent: Sent[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const url = String(input)
    if (url === URL_) return mcp.fetch(input, init)
    if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    const { model, tools = [], ...body } = JSON.parse(String(init.body))
    const triage = isClassifyPrompt(body.input ?? body.messages[0].content)
    const text = triage ? '{"verdict":"answerable","confidence":"high"}' : 'The answer.'
    const headers = new Headers(init.headers)
    const key = headers.get('authorization')
    if (!triage) sent.push({ key, model, tools: tools.map((t: { name: string }) => t.name) })
    const usage = { input_tokens: 10, output_tokens: 2 }
    if (url.endsWith('/v1/messages'))
      return Response.json({ content: [{ type: 'text', text }], usage })
    const output = [{ type: 'message', content: [{ type: 'output_text', text }] }]
    return Response.json({ status: 'completed', output, usage })
  })
  onTestFinished(() => void vi.unstubAllGlobals())
  return sent
}

/** A running service, and the console saving into the same store and secrets beside it. */
async function setup(over: Partial<AppConfig> = {}) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  for (const model of [claude, 'gpt-x'])
    await setTariff(ports.session, model, { inputMicroPerToken: 1, outputMicroPerToken: 1 })
  const mcp = new FakeMcpServer({
    tools: ['get', 'list', 'put'].map(name => ({ name })),
    onCall: () => textResult('ok'),
  })
  const sent = stubNetwork(mcp)
  const allowlist = ['U_HUMAN']
  const channels = [
    { ...boundChannel(makeTestConfig()), allowlist },
    { channelId: 'C2', allowlist, admins: [] },
  ]
  const config = makeTestConfig({ channels, ...over })
  const secrets = new InMemorySecrets()
  let now = 0
  const publisher = new FakeConversationPublisher()
  const chat = routeChat({ slack: { publisher, progress: recordingProgress().progress } })
  const start = () =>
    compose(config, recordingLogger().logger, chat, {
      storage: () => ({ ports, dataDir: '/tmp' }),
      runtime: { skills: { runnable: [], errors: [] }, executor: { run: vi.fn() } },
      recovery: false,
      secrets: cachedSecrets(secrets, () => now),
    })
  let core = await start()
  let n = 0
  const ask = async (channelId = 'C2') => {
    const event = { channelId, text: 'What is photosynthesis?', userId: 'U_HUMAN' }
    await core.dispatch(
      makeChannelMessage({ ...event, eventId: `E${++n}`, ts: `1.${n}` }),
      async () => {},
    )
    return publisher.replies.at(-1)?.text ?? ''
  }
  const { logger } = recordingLogger()
  const provider = async (change: object) =>
    expect(
      await saveProvider(
        {
          config: ports.config,
          caps: ports.session,
          secrets,
          environment: {
            settings: { models: [{ id: claude, provider: 'anthropic' }], defaultModel: claude },
            hasKey: p => p === 'anthropic',
          },
          checkKey: async () => 'accepted',
          logger,
        },
        'g-1',
        { on: true, capUsd: null, ...change },
      ),
    ).toMatchObject({ status: 'saved' })
  const connector = async (change: object) =>
    expect(
      await saveConnector(
        {
          config: ports.config,
          state: ports.connectors.state,
          secrets,
          environment: { channels, hasKey: () => false },
          logger,
        },
        'g-1',
        { id: 'crm', on: true, ...change },
      ),
    ).toEqual({ status: 'saved' })
  return {
    ask,
    sent,
    provider,
    connector,
    ports,
    secrets,
    restart: async () => void (core = await start()),
    later: (ms: number) => void (now += ms),
  }
}
const anthropic = { id: 'anthropic', models: [{ id: claude }] }
const openai = { id: 'openai', models: [{ id: 'gpt-x', inputLimit: 1000 }], key: 'openai-key-1' }

describe('provider settings apply to the next chat request, with no restart (AC2)', () => {
  it('uses the saved models and key, then the replaced key', async () => {
    const { ask, sent, provider } = await setup()
    await ask()
    await provider(openai)
    await provider({ ...anthropic, on: false })
    await ask()
    await provider({ ...openai, key: 'openai-key-2' })
    await ask()
    expect(sent.map(s => [s.model, s.key])).toEqual([
      [claude, 'Bearer sk-test'],
      ['gpt-x', 'Bearer openai-key-1'],
      ['gpt-x', 'Bearer openai-key-2'],
    ])
  })

  it('refuses from the next request a provider switched off', async () => {
    const { ask, sent, provider } = await setup()
    await provider({ ...anthropic, on: false })
    expect(await ask()).toContain(claude)
    expect(sent).toEqual([])
    await provider(anthropic)
    await ask()
    expect(sent).toHaveLength(1)
  })

  it('applies a cap, and an empty cap', async () => {
    const { ask, sent, provider } = await setup()
    await provider({ ...anthropic, capUsd: 0.01 })
    await ask()
    expect(sent).toEqual([])
    await provider(anthropic)
    await ask()
    expect(sent).toHaveLength(1)
  })

  it('reads a key again at most 60 seconds later', async () => {
    const { ask, sent, provider, secrets, later } = await setup()
    await provider(openai)
    await provider({ ...anthropic, on: false })
    await ask()
    secrets.failing = true
    later(SECRET_TTL_MS - 1)
    await ask()
    expect(sent).toHaveLength(2)
    later(1)
    await ask().catch(() => {})
    expect(sent).toHaveLength(2)
  })

  it('survives a restart: the environment does not undo the console', async () => {
    const providers = {
      models: [{ id: claude, provider: 'anthropic' as const }],
      defaultModel: claude,
    }
    const { ask, sent, provider, restart } = await setup({ providers })
    await provider(openai)
    await provider({ ...anthropic, on: false })
    await restart()
    await ask()
    expect(sent.map(s => s.model)).toEqual(['gpt-x'])
  })
})

describe('Connector settings apply to the next turn (AC3)', () => {
  const tool = (name: string, read: boolean, enabled: boolean) => ({ name, read, enabled })

  it('offers exactly the ticked tools, only in the chosen channel', async () => {
    const { ask, sent, connector } = await setup()
    await ask()
    await connector({ url: URL_, tools: [], channels: ['C2'], key: 'crm-key-0001' })
    await connector({
      tools: [tool('get', true, true), tool('put', false, true)],
      channels: ['C2'],
    })
    await ask()
    await ask('C_FOO_TAG')
    await connector({ tools: [tool('list', true, true)], channels: ['C_FOO_TAG'] })
    await ask()
    await ask('C_FOO_TAG')
    const crm = sent.map(s => s.tools.filter(t => t.startsWith('crm__')))
    expect(crm).toEqual([[], ['crm__get', 'crm__put'], [], [], ['crm__list']])
  })
})
