import { FakeMcpServer, textResult, type FakeMcpOptions } from '@learnn/connectors/test-utils'
import { setTariff } from '@learnn/session'
import { isClassifyPrompt } from '@learnn/session/test-utils'
import {
  createLogger,
  plainText,
  replyThreadTs,
  type AppConfig,
  type ThreadSettings,
} from '@learnn/shared'
import {
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { onTestFinished, vi } from 'vitest'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

export const KEY = 'sentinel-key-value'
const MCP_URL = 'https://mcp.example.com/mcp'
export const telegramChat = '-100200'
const crm = {
  id: 'crm',
  url: MCP_URL,
  keyRef: 'CRM_KEY',
  readTools: ['get_account'],
}
const lookup = { tool: 'get_account', args: { id: '{ref}' } }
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

function appConfig(
  enabled: string[] | null,
  enabledWrites: string[],
  withLookup: boolean,
): AppConfig {
  const base = makeTestConfig()
  const connectors = enabled && { connectors: enabled }
  const allowlist = ['U_HUMAN']
  const writeTools = [{ name: 'create_account', ...(withLookup && { lookup }) }]
  return makeTestConfig({
    ...(enabled && { connectors: [{ ...crm, writeTools, enabledWrites }] }),
    channels: [
      { ...boundChannel(base), allowlist, ...connectors },
      { channelId: 'C_CHAT', allowlist, admins: [], ...connectors },
      { channelId: telegramChat, allowlist, admins: [], ...connectors },
      { channelId: 'C_OFF', allowlist, admins: [] },
    ],
  })
}

/** Both the SDK and the gateway use the global fetch; nothing else in the service is replaced. */
function stubFetch(server: FakeMcpServer, tool: string): ModelRequest[] {
  const modelRequests: ModelRequest[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    if (String(input) === MCP_URL) return server.fetch(input, init)
    if (String(input).endsWith('/count_tokens')) return Response.json({ input_tokens: 10 })
    if (!String(input).endsWith('/v1/messages')) throw new Error(`Unexpected request: ${input}`)
    const request = JSON.parse(String(init.body)) as ModelRequest
    modelRequests.push(request)
    return Response.json({ content: modelReply(request, tool), usage })
  })
  onTestFinished(() => void vi.unstubAllGlobals())
  return modelRequests
}

function openStore() {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  /** Everything the store holds, whatever the table. */
  const stored = () =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
      .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      .join('\n')
  /** Drops the claim on received messages, so a redelivery reaches the model again. */
  const forgetInputs = () => void db.exec('DELETE FROM inputs')
  return { ports: sqlitePorts(db), stored, forgetInputs }
}

/** The real composition: only the model provider and the MCP server behind `fetch` are fakes. */
export async function setup({
  mcp = {} as FakeMcpOptions,
  tool = 'crm__get_account',
  enabled = ['crm'] as string[] | null,
  key = KEY as string | null,
  writes = [] as string[],
  withLookup = true,
} = {}) {
  const { ports, ...views } = openStore()
  const config = appConfig(enabled, writes, withLookup)
  await setTariff(ports.session, config.anthropic.model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 1,
  })
  const server = new FakeMcpServer({
    tools: [{ name: 'get_account' }, { name: 'create_account' }, { name: 'delete_account' }],
    onCall: () => textResult('Acme renews in May'),
    ...mcp,
  })
  const modelRequests = stubFetch(server, tool)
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
  const ask = async (channelId = 'C_CHAT', text = 'When does Acme renew?', eventId = 'Ev1') => {
    const event = makeChannelMessage({ channelId, text, userId: 'U_HUMAN', eventId })
    await core.dispatch(event, async () => {})
    return plainText(publisher.replies.at(-1)?.text ?? '')
  }
  const { audit, state } = ports.connectors
  const { integrity } = ports
  /** What a Tune save leaves for the thread `ask` writes in. */
  const tune = (settings: ThreadSettings, channelId = 'C_CHAT') => {
    const { teamId, ...message } = makeChannelMessage({ channelId })
    const thread = { teamId, channelId, threadTs: replyThreadTs({ teamId, ...message }) }
    return ports.collaboration.threadSettings.setThreadSettings(thread, settings)
  }
  const { config: configStore } = ports
  const io = { modelRequests, logs, publisher }
  return { ask, tune, server, audit, state, integrity, config: configStore, ...io, ...views }
}

export const outcomes = async ({ audit }: Pick<Awaited<ReturnType<typeof setup>>, 'audit'>) =>
  (await audit.list()).map(r => [r.connector, r.tool, r.outcome])
