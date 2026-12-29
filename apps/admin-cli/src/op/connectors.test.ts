import { FakeMcpServer, textResult, type FakeMcpOptions } from '@learnn/connectors/test-utils'
import { listAudit } from '@learnn/integrity'
import type { OperationStatus } from '@learnn/shared'
import { integrityStore, openTestDb, runIntegrityMigrations } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { operationConnectors } from './connectors.js'
import { linkOperation } from './link.js'
import { retryOperation } from './retry.js'

const lookup = { tool: 'get_account', args: { id: '{ref}' } }
const crm = {
  id: 'crm',
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get_account'],
  writeTools: [
    { name: 'create_account', lookup },
    { name: 'set_plan', idempotent: true, lookup },
    { name: 'add_note' },
  ],
  enabledWrites: ['create_account', 'set_plan', 'add_note'],
}
const env = { FOO_TAG_CONNECTORS: JSON.stringify([crm]), CRM_KEY: 'k' }
const operatorId = 'U1'

/** One Connector write left in `state` by the gateway. */
async function setup(tool: string, state: OperationStatus, mcp: FakeMcpOptions = {}) {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  runIntegrityMigrations(db)
  const store = integrityStore(db)
  const type = `crm.${tool}`
  const keyed = tool === 'set_plan' && { idempotencyKey: 'key' }
  const plan = { runId: 'turn', type, input: { id: 'acme' }, callKey: 'key', ...keyed }
  const { id } = await store.planCall(plan)
  await store.transitionOperation(id, { from: 'planned', to: 'in_flight' })
  await store.transitionOperation(id, { from: 'in_flight', to: state })
  const server = new FakeMcpServer({ onCall: () => textResult('{"id":"acme-1"}'), ...mcp })
  const connector = operationConnectors(env, server.fetch)(type)
  const row = () => store.getOperation(id)
  const actions = async () => (await listAudit(store, id)).map(a => a.action)
  return { store, id, server, connector, row, actions }
}

describe('agent op link on a Connector write', () => {
  it('settles after the lookup tool confirms the reference', async () => {
    const { store, id, server, connector, row, actions } = await setup(
      'create_account',
      'uncertain',
    )
    const res = await linkOperation(store, connector, { id, ref: 'acme-1', operatorId })
    expect(res.code).toBe(0)
    expect(await row()).toMatchObject({ state: 'succeeded', externalRef: 'acme-1' })
    expect(server.calls).toEqual(['get_account'])
    expect(await actions()).toEqual(['link'])
  })

  it.each([
    ['the lookup does not confirm', 'create_account', /not found/, 'link-rejected'],
    ['the tool has no lookup', 'add_note', /no lookup tool/, 'link-unverifiable'],
  ])('stays uncertain when %s', async (_, tool, output, action) => {
    const { store, id, connector, row, actions } = await setup(tool, 'uncertain')
    const res = await linkOperation(store, connector, { id, ref: 'other-9', operatorId })
    expect(res).toMatchObject({ code: 1, output: expect.stringMatching(output) })
    expect((await row())?.state).toBe('uncertain')
    expect(await actions()).toEqual([action])
  })
})

describe('agent op retry on a Connector write', () => {
  it.each(['uncertain', 'failed'] as const)('re-sends a %s idempotent write', async state => {
    const { store, id, server, connector, row } = await setup('set_plan', state)
    expect((await retryOperation(store, connector, { id, operatorId })).code).toBe(0)
    expect(server.requests.at(-1)?.params).toMatchObject({ arguments: { id: 'acme' } })
    expect(await row()).toMatchObject({ id, state: 'succeeded' })
  })

  it.each(['uncertain', 'failed'] as const)('refuses a %s non-idempotent one', async state => {
    const { store, id, server, connector, row, actions } = await setup('create_account', state)
    const res = await retryOperation(store, connector, { id, operatorId })
    expect(res).toMatchObject({ code: 1, output: expect.stringMatching(/cannot be retried/) })
    expect(res.output.includes('link <external-ref>')).toBe(state === 'uncertain')
    expect((await row())?.state).toBe(state)
    expect(server.requests).toEqual([])
    expect(await actions()).toEqual(['retry-rejected'])
  })
})

describe('an uncertain write without a lookup', () => {
  it('is refused by retry without suggesting link', async () => {
    const { store, id, connector } = await setup('add_note', 'uncertain')
    const { output } = await retryOperation(store, connector, { id, operatorId })
    expect(output).toMatch(/no lookup.*check by hand/)
    expect(output).not.toMatch(/\blink\b/)
  })
})

describe('operationConnectors', () => {
  const none: typeof fetch = () => Promise.reject(new Error('no request expected'))

  it('keeps the connectors configured by environment', () => {
    const slack = { ...env, SLACK_BOT_TOKEN: 'xoxb-1' }
    expect(operationConnectors(slack, none)('slack.post')?.operations).toContain('slack.post')
    expect(operationConnectors({}, none)('crm.create_account')).toBeUndefined()
  })
})
