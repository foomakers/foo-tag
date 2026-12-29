import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { presentBudgetBlock } from '@learnn/collaboration'
import { setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import { untrusted, type ChannelDefaults, type ProviderSettings } from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const base = makeTestConfig()
const { model: claude } = base.anthropic
const { channelId } = boundChannel(base)
const providers: ProviderSettings = {
  models: [
    { id: claude, provider: 'anthropic' },
    { id: 'gpt-x', provider: 'openai', inputLimit: 1000, effort: true },
  ],
  defaultModel: claude,
}
const anthropic = 'https://api.anthropic.com/v1/messages'
const openai = 'https://api.openai.com/v1/responses'
const thread = (threadTs: string) => ({ teamId: 'T1', channelId, threadTs })

interface Body {
  model: string
  input?: string
  messages?: { content: string }[]
}

const promptOf = ({ input, messages }: Body) => input ?? messages?.[0]?.content ?? ''

function modelText(prompt: string): string {
  if (isClassifyPrompt(prompt)) return '{"verdict":"answerable","confidence":"high"}'
  return prompt.startsWith('{') ? '{"decision":"reply","text":"Passive answer"}' : 'The answer.'
}

/** Records generations; the free token count is answered, and recorded in `calls` only. */
function stubProviders() {
  const calls: string[] = []
  const sent: { url: string; body: Body; triage: boolean }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { url } = new Request(input, init)
    calls.push(url)
    if (url === `${anthropic}/count_tokens`) return Response.json({ input_tokens: 10 })
    if (url !== anthropic && url !== openai) throw new Error(`Unexpected request: ${url}`)
    const body = JSON.parse(String(init.body)) as Body
    const text = modelText(promptOf(body))
    sent.push({ url, body, triage: isClassifyPrompt(promptOf(body)) })
    const usage = { input_tokens: 10, output_tokens: 2 }
    if (url === anthropic) return Response.json({ content: [{ type: 'text', text }], usage })
    const output = [{ type: 'message', content: [{ type: 'output_text', text }] }]
    return Response.json({ status: 'completed', output, usage })
  })
  return { calls, sent }
}

async function setup(settings?: ProviderSettings, priced = [claude, 'gpt-x']) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    await close()
  })
  for (const model of priced)
    await setTariff(ports.session, model, { inputMicroPerToken: 1, outputMicroPerToken: 2 })
  const http = stubProviders()
  const publisher = new FakeConversationPublisher()
  const { progress } = recordingProgress()
  const config = makeTestConfig({
    channels: [{ ...boundChannel(base), allowlist: ['U_HUMAN'] }],
    openai: { apiKey: 'key-openai' },
    ...(settings && { providers: settings }),
  })
  const chat = routeChat({ slack: { publisher, progress } })
  const core = await compose(config, recordingLogger().logger, chat, {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: { skills: { runnable: [], errors: [] }, executor: { run: async () => ({}) as never } },
    recovery: false,
  })
  let sequence = 0
  const message = (threadTs: string, text: string) => {
    const n = ++sequence
    return makeChannelMessage({ threadTs, text, eventId: `E${n}`, ts: `1700000000.00010${n}` })
  }
  const send = (threadTs: string, text = 'What is photosynthesis?') =>
    core.dispatch(message(threadTs, text), async () => {})
  const overhear = (threadTs: string) =>
    core.dispatch(
      { ...message(threadTs, 'The threshold was 30.'), addressed: false },
      async () => {},
      { kind: 'passive' },
    )
  const { threadSettings } = ports.collaboration
  const texts = () => publisher.replies.map(r => r.text)
  const setDefaults = (defaults: Omit<ChannelDefaults, 'channelId'>) =>
    ports.config.putChannelDefaults({ channelId, ...defaults })
  return { ...http, threadSettings, setDefaults, send, overhear, texts }
}

const onDefault = [
  { url: anthropic, triage: true, body: { model: claude, max_tokens: 1024 } },
  { url: anthropic, triage: false, body: { model: claude, max_tokens: 1024 } },
]

describe('model of an answer', () => {
  it('keeps today requests with ANTHROPIC_* only', async () => {
    const { calls, sent, send, texts } = await setup()
    await send('1.1')
    expect(calls).toEqual([
      `${anthropic}/count_tokens`,
      anthropic,
      `${anthropic}/count_tokens`,
      anthropic,
    ])
    expect(sent).toMatchObject(onDefault)
    for (const { body } of sent) expect(body).not.toHaveProperty('output_config')
    expect(texts()).toEqual(['The answer.'])
  })

  it('answers with the thread model, triaging on the default one', async () => {
    const { sent, threadSettings, send, texts } = await setup(providers)
    await send('1.1')
    expect(sent.splice(0)).toMatchObject(onDefault)
    await threadSettings.setThreadSettings(thread('1.1'), { model: 'gpt-x', effort: 'high' })
    await send('1.1')
    expect(sent.splice(0)).toMatchObject([
      onDefault[0],
      { url: openai, triage: false, body: { model: 'gpt-x', reasoning: { effort: 'high' } } },
    ])
    await send('2.1')
    expect(sent).toMatchObject(onDefault)
    expect(texts()).toEqual(['The answer.', 'The answer.', 'The answer.'])
  })

  it('triages and answers on a default model of another provider', async () => {
    const { sent, send, texts } = await setup({
      ...providers,
      defaultModel: 'gpt-x',
      defaultEffort: 'low',
    })
    await send('1.1')
    expect(sent).toMatchObject([
      { url: openai, triage: true, body: { model: 'gpt-x' } },
      { url: openai, triage: false, body: { model: 'gpt-x', reasoning: { effort: 'low' } } },
    ])
    expect(texts()).toEqual(['The answer.'])
  })

  it('refuses an unlisted thread model, listing the allowed ids', async () => {
    const { calls, threadSettings, send, texts } = await setup(providers)
    await threadSettings.setThreadSettings(thread('1.1'), { model: 'gpt-gone' })
    await send('1.1')
    expect(calls).toEqual([])
    expect(texts()).toHaveLength(1)
    for (const id of ['gpt-gone', claude, 'gpt-x']) expect(texts()[0]).toContain(id)
  })
})

describe('channel defaults of an answer (#158)', () => {
  const low = { model: 'gpt-x', reasoning: { effort: 'low' } }

  it('apply from the next answer of a thread without its own override', async () => {
    const { sent, threadSettings, setDefaults, send } = await setup(providers)
    await send('1.1')
    expect(sent.splice(0)).toMatchObject(onDefault)
    await setDefaults({ model: 'gpt-x', effort: 'low' })
    await send('1.1')
    expect(sent.splice(0)).toMatchObject([onDefault[0], { url: openai, body: low }])
    await threadSettings.setThreadSettings(thread('2.1'), { model: claude })
    await send('2.1')
    expect(sent.splice(0)).toMatchObject(onDefault)
    await setDefaults({})
    await send('1.1')
    expect(sent).toMatchObject(onDefault)
  })

  it('no longer allowed: no answer, the allowed ids instead', async () => {
    const { calls, setDefaults, send, texts } = await setup(providers)
    await setDefaults({ model: 'gpt-gone' })
    await send('1.1')
    expect(calls).toEqual([])
    expect(texts()).toHaveLength(1)
    for (const id of ['gpt-gone', claude, 'gpt-x']) expect(texts()[0]).toContain(id)
    // Clearing the thread falls back to the same stale default.
    expect(texts()[0]).not.toContain('model default')
    expect(texts()[0]).toMatch(/channel admin/)
  })
})

describe('model of a passive reply', () => {
  it('uses the thread model', async () => {
    const { sent, threadSettings, overhear, texts } = await setup(providers)
    await threadSettings.setThreadSettings(thread('1.1'), { model: 'gpt-x' })
    await overhear('1.1')
    expect(sent).toMatchObject([{ url: openai, body: { model: 'gpt-x' } }])
    expect(texts()).toEqual([untrusted('Passive answer')])
  })

  it('stays silent on an unlisted thread model', async () => {
    const { calls, threadSettings, overhear, texts } = await setup(providers)
    await threadSettings.setThreadSettings(thread('1.1'), { model: 'gpt-gone' })
    await overhear('1.1')
    expect(calls).toEqual([])
    expect(texts()).toEqual([])
  })
})

describe('status budget line', () => {
  it('shows the block of the effective model', async () => {
    const { threadSettings, send, texts } = await setup(providers, [claude])
    await threadSettings.setThreadSettings(thread('1.1'), { model: 'gpt-x' })
    await send('1.1')
    const reason = 'no price for model gpt-x'
    expect(texts()).toEqual([presentBudgetBlock({ reason })])
    await send('1.1', 'status')
    await send('2.1', 'status')
    expect(texts()[1]).toContain(reason)
    expect(texts()[2]).not.toContain(reason)
  })

  it('still answers when the thread model is refused', async () => {
    const { calls, threadSettings, send, texts } = await setup(providers)
    await threadSettings.setThreadSettings(thread('1.1'), { model: 'gpt-gone' })
    await send('1.1', 'status')
    expect(texts()).toEqual([expect.stringContaining('Budget blocks: none')])
    expect(calls).toEqual([])
  })
})
