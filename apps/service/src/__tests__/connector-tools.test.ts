import { CATALOG } from '@learnn/connectors'
import { createLogger } from '@learnn/shared'
import { boundChannel, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { connectorToolsFor } from '../connector-tools.js'
import { KEY, outcomes, setup, telegramChat } from './connector-harness.js'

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

  it('offers a thread only the Connectors it selected (#159 AC3)', async () => {
    const s = await setup()
    await s.tune({ connectors: [] })
    expect(await s.ask()).toContain('No tools.')
    expect(s.modelRequests.every(r => r.tools === undefined)).toBe(true)
    await s.tune({ connectors: undefined } as never)
    expect(await s.ask('C_CHAT', 'When does Acme renew?', 'Ev2')).toContain('Acme renews in May')
  })

  it('offers only the default Connectors of the channel (#158)', async () => {
    const s = await setup()
    await s.config.putChannelDefaults({ channelId: 'C_CHAT', connectors: [] })
    expect(await s.ask('C_CHAT')).toContain('No tools.')
    await s.config.putChannelDefaults({ channelId: 'C_CHAT' })
    expect(await s.ask('C_CHAT', undefined, 'Ev2')).toContain('Found: Acme renews in May')
  })

  it('lets a thread select an enabled Connector its channel default leaves out (#159)', async () => {
    const s = await setup()
    await s.config.putChannelDefaults({ channelId: 'C_CHAT', connectors: [] })
    await s.tune({ connectors: ['crm'] })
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

  it('logs that an OAuth-only preset cannot be enabled, without reading its key', async () => {
    CATALOG.notion.oauthOnly = true
    onTestFinished(() => void delete CATALOG.notion.oauthOnly)
    const { ports, close } = openSqliteStorage()
    onTestFinished(() => close())
    await ports.config.putConnector({ id: 'wiki', preset: 'notion', keyRef: 'WIKI_KEY' })
    const channels = [{ ...boundChannel(makeTestConfig()), connectors: ['wiki'] }]
    const logs: string[] = []
    const keyReads: string[] = []
    const readKey = (ref: string) => void keyReads.push(ref)
    const logger = createLogger('trace', { write: line => void logs.push(line) })
    await connectorToolsFor({ channels }, ports, readKey, logger).enableAll()
    expect(logs.join('')).toMatch(/only accepts OAuth.*connector not enabled/)
    expect(keyReads).toEqual([])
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
