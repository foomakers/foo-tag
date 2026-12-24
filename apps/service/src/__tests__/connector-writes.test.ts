import type { FakeMcpOptions } from '@learnn/connectors/test-utils'
import { boundChannel, makeTestConfig } from '@learnn/shared/test-utils'
import { describe, expect, it } from 'vitest'
import { outcomes, setup, telegramChat } from './connector-harness.js'

const tool = 'crm__create_account'
const writes = ['create_account']
const lost: FakeMcpOptions = {
  override: { 'tools/call': () => new Response(null, { status: 502 }) },
}
const notice =
  /1 uncertain operation .*\n• #1 `crm\.create_account` — `agent op 1 link <external-ref>`/

describe('Connector writes in the composed service', () => {
  it.each([
    ['bound Slack', boundChannel(makeTestConfig()).channelId],
    ['chat-only Slack', 'C_CHAT'],
    ['Telegram', telegramChat],
  ])('performs an enabled write without asking in a %s channel', async (_, channelId) => {
    const s = await setup({ tool, writes })
    expect(await s.ask(channelId, 'Create the Acme account')).toContain('Found: Acme renews in May')
    expect(s.server.calls).toEqual(['create_account'])
    expect(await s.integrity.getOperation(1)).toMatchObject({
      runId: JSON.stringify(['T1', channelId, 'Ev1']),
      type: 'crm.create_account',
      state: 'succeeded',
      input: { id: 'acme' },
    })
    expect(await outcomes(s)).toEqual([['crm', 'create_account', 'ok']])
    expect(s.publisher.replies).toHaveLength(1)
  })

  it('neither offers nor performs a write the admin has not enabled', async () => {
    const s = await setup({ tool })
    expect(await s.ask()).not.toContain('Acme renews')
    expect(s.modelRequests.at(-1)?.tools?.map(t => t.name)).toEqual(['crm__get_account'])
    expect(s.server.calls).toEqual([])
    expect(await s.integrity.getOperation(1)).toBeUndefined()
    expect(await outcomes(s)).toEqual([['crm', 'create_account', 'rejected-grant']])
  })
})

describe('an uncertain Connector write', () => {
  it('is stated in the reply and listed by status', async () => {
    const s = await setup({ tool, writes, mcp: lost })
    expect(await s.ask()).toMatch(notice)
    expect(await s.ask('C_CHAT', 'status', 'Ev2')).toMatch(notice)
  })

  it('without a lookup suggests no link in the reply nor in status', async () => {
    const s = await setup({ tool, writes, mcp: lost, withLookup: false })
    const byHand = /• #1 `crm\.create_account` — no lookup: check by hand/
    expect(await s.ask()).toMatch(byHand)
    expect(await s.ask('C_CHAT', 'status', 'Ev2')).toMatch(byHand)
  })

  it('is not sent again by a redelivered message, even when its claim is lost', async () => {
    const s = await setup({ tool, writes, mcp: lost })
    await s.ask()
    s.server.options.override = {}
    await s.ask()
    expect(s.publisher.replies).toHaveLength(1)
    s.forgetInputs()
    expect(await s.ask()).toMatch(notice)
    expect(s.publisher.replies).toHaveLength(2)
    expect(s.server.calls).toEqual(['create_account'])
  })

  it('is not sent again by the same request later in the thread', async () => {
    const s = await setup({ tool, writes, mcp: lost })
    await s.ask()
    s.server.options.override = {}
    expect(await s.ask('C_CHAT', 'Create the Acme account', 'Ev2')).toMatch(notice)
    expect(s.server.calls).toEqual(['create_account'])
  })
})
