import { FakeMcpServer, textResult, type FakeMcpOptions } from '@learnn/connectors/test-utils'
import { setTariff } from '@learnn/session'
import { isClassifyPrompt } from '@learnn/session/test-utils'
import { createLogger, type AppConfig } from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const KEY = 'sentinel-key-value'
const MCP_URL = 'https://mcp.example.com/mcp'
const telegramChat = '-100200'
const crm = { id: 'crm', url: MCP_URL, keyRef: 'CRM_KEY', readTools: ['get_account'] }
const usage = { input_tokens: 10, output_tokens: 2 }

type Block = Record<string, unknown>
interface ModelRequest {
  messages: { role: string; content: string | Block[] }[]
  tools?: { name: string }[]
}

/** The model asks for `tool` once when tools are offered, then repeats the result it was given. */
function modelReply({ messages, tools }: ModelRequest, tool: string): Block[] {
  const last = messages.at(-1)!.content
  if (typeof last !== 'string') return [{ type: 'text', text: `Found: ${last[0]!['content']}` }]
  if (isClassifyPrompt(last))
    return [{ type: 'text', text: '{"verdict":"answerable","confidence":"high"}' }]
  if (!tools?.some(t => t.name.startsWith('crm__'))) return [{ type: 'text', text: 'No tools.' }]
  return [{ type: 'tool_use', id: 't1', name: tool, input: { id: 'acme' } }]
}

function appConfig(enabled: string[] | null): AppConfig {
  const base = makeTestConfig()
  const connectors = enabled && { connectors: enabled }
  const allowlist = ['U_HUMAN']
  return makeTestConfig({
    ...(enabled && { connectors: [crm] }),
    channels: [
      { ...boundChannel(base), allowlist, ...connectors },
      { channelId: 'C_CHAT', allowlist, admins: [], ...connectors },
      { channelId: telegramChat, allowlist, admins: [], ...connectors },
      { channelId: 'C_OFF', allowlist, admins: [] },
    ],
  })
}

/** The real composition: only the model provider and the MCP server behind `fetch` are fakes. */
async function setup({
  mcp = {} as FakeMcpOptions,
  tool = 'crm__get_account',
  enabled = ['crm'] as string[] | null,
  key = KEY as string | null,
} = {}) {
  const db = openTestDb()
  const ports = sqlitePorts(db)
  const config = appConfig(enabled)
  await setTariff(ports.session, config.anthropic.model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 1,
  })
  const server = new FakeMcpServer({
    tools: [{ name: 'get_account' }, { name: 'delete_account' }],
    onCall: () => textResult('Acme renews in May'),
    ...mcp,
  })
  const modelRequests: ModelRequest[] = []
  // Both the SDK and the gateway use the global fetch; nothing else in the service is replaced.
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    if (String(input) === MCP_URL) return server.fetch(input, init)
    if (String(input).endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    if (!String(input).endsWith('/v1/messages')) throw new Error(`Unexpected request: ${input}`)
    const request = JSON.parse(String(init.body)) as ModelRequest
    modelRequests.push(request)
    return Response.json({ content: modelReply(request, tool), usage })
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
    db.close()
  })
  const logs: string[] = []
  const logger = createLogger('trace', { write: line => void logs.push(line) })
  const publisher = new FakeConversationPublisher()
  const chat = { publisher, progress: recordingProgress().progress }
  const core = await compose(config, logger, routeChat({ slack: chat, telegram: chat } as never), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime: { skills: { runnable: [], errors: [] }, executor: { run: vi.fn() } },
    recovery: false,
    connectorKey: ref => (ref === 'CRM_KEY' && key ? key : undefined),
  })
  let n = 0
  const ask = async (channelId = 'C_CHAT', text = 'When does Acme renew?') => {
    n += 1
    const id = { eventId: `Ev${n}`, ts: `1700000000.00010${n}` }
    const message = makeChannelMessage({ channelId, text, userId: 'U_HUMAN', ...id })
    await core.dispatch(message, async () => {})
    return publisher.replies.at(-1)?.text
  }
  /** Everything the store holds, whatever the table. */
  const stored = () =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
      .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      .join('\n')
  const { audit, state } = ports.connectors
  return { ask, server, modelRequests, logs, stored, audit, state, publisher, config: ports.config }
}

const outcomes = async ({ audit }: Pick<Awaited<ReturnType<typeof setup>>, 'audit'>) =>
  (await audit.list()).map(r => [r.connector, r.tool, r.outcome])

describe('Connectors in the composed service', () => {
  it.each([
    ['bound Slack', undefined],
    ['chat-only Slack', 'C_CHAT'],
    ['Telegram', telegramChat],
  ])('answers with company data in a %s channel', async (_, channel) => {
    const channelId = channel ?? boundChannel(makeTestConfig()).channelId
    const s = await setup()
    expect(await s.ask(channelId)).toContain('Found: Acme renews in May')
    expect(await s.audit.list()).toEqual([
      expect.objectContaining({
        channelId,
        userId: 'U_HUMAN',
        connector: 'crm',
        tool: 'get_account',
        outcome: 'ok',
      }),
    ])
    expect(s.modelRequests.at(-1)?.tools?.map(t => t.name)).not.toContain('crm__delete_account')
  })

  it('a call outside the grant supplies no data to the reply', async () => {
    const s = await setup({ tool: 'crm__delete_account' })
    expect(await s.ask()).not.toContain('Acme renews')
    expect(s.server.calls).toEqual([])
    expect(await outcomes(s)).toEqual([['crm', 'delete_account', 'rejected-grant']])
  })

  it('offers nothing in a channel that enables no Connector', async () => {
    const s = await setup()
    expect(await s.ask('C_OFF')).toContain('No tools.')
    expect(s.modelRequests.every(r => r.tools === undefined)).toBe(true)
    expect(await s.audit.list()).toEqual([])
  })

  it('offers only the default Connectors of the channel (#158)', async () => {
    const s = await setup()
    await s.config.putChannelDefaults({ channelId: 'C_CHAT', connectors: [] })
    expect(await s.ask('C_CHAT')).toContain('No tools.')
    await s.config.putChannelDefaults({ channelId: 'C_CHAT' })
    expect(await s.ask('C_CHAT')).toContain('Found: Acme renews in May')
  })

  it('starts unchanged when no Connector is configured', async () => {
    const s = await setup({ enabled: null })
    expect(await s.ask()).toContain('No tools.')
    expect(s.server.requests).toEqual([])
    expect(s.stored()).not.toContain('mcp:')
  })
})

describe('Connector keys in the composed service', () => {
  it('verifies enabled Connectors at start and logs why one failed', async () => {
    const accepted = await setup()
    expect(accepted.server.requests.map(r => r.method)).toContain('tools/list')

    const refused = await setup({
      mcp: { override: { initialize: () => new Response(KEY, { status: 401 }) } },
    })
    expect(refused.logs.join('')).toMatch(/refused the key/)
    expect(await refused.state.get('mcp:crm')).toMatchObject({ reason: 'revoked' })
    await refused.ask()
    expect(await outcomes(refused)).toEqual([['crm', 'get_account', 'rejected-no-key']])
  })

  it.each(['C_CHAT', 'C_OFF', boundChannel(makeTestConfig()).channelId])(
    'keeps a revoked Connector out of the thread status in %s',
    async channelId => {
      const s = await setup({
        mcp: { override: { initialize: () => new Response(null, { status: 401 }) } },
      })
      expect(await s.state.get('mcp:crm')).toMatchObject({ reason: 'revoked' })
      const status = await s.ask(channelId, 'status')
      expect(status).toContain('Conversation status:')
      expect(status).not.toMatch(/mcp:|skills blocked/)
    },
  )

  it('starts and reports the call when the key is missing', async () => {
    const s = await setup({ key: null })
    expect(s.logs.join('')).toMatch(/CRM_KEY is not set/)
    await s.ask()
    expect(s.server.requests).toEqual([])
    expect(await outcomes(s)).toEqual([['crm', 'get_account', 'rejected-no-key']])
  })

  it.each<[string, FakeMcpOptions]>([
    ['a normal call', {}],
    ['a server echoing the key', { onCall: () => textResult(`key=${KEY}`) }],
    ['a failing server', { override: { 'tools/call': () => new Response(KEY, { status: 500 }) } }],
    ['a revoked key', { override: { 'tools/call': () => new Response(KEY, { status: 401 }) } }],
  ])('keeps the key out of model, logs, store and chat: %s', async (_, mcp) => {
    const s = await setup({ mcp })
    await s.ask()
    expect(s.server.requests.at(-1)?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    for (const seen of [s.modelRequests, s.logs, s.publisher.replies])
      expect(JSON.stringify(seen)).not.toContain(KEY)
    expect(s.stored()).not.toContain(KEY)
    expect(await s.audit.list()).toHaveLength(1)
  })
})
