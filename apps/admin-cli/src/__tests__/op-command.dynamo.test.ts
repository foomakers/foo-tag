import { FakeMcpServer, textResult } from '@learnn/connectors/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { describe, expect, it, onTestFinished } from 'vitest'
import { run } from '../index.js'
import { fakeDynamo } from './fake-dynamo.js'

const operatorId = 'U1'
const userToken = 'xoxp-operator'
const botToken = 'xoxb-bot'
const crmKey = 'shell-crm-key'
const crmKeyRef = 'connector/crm:1'
const url = 'https://crm.example.com/mcp'
const ref = 'acme-1'
const input = { accountId: 'acme-1', plan: 'pro' }
const lookup = { tool: 'get_account', args: { id: '{ref}' } }
const writeTools = [
  { name: 'create_account', lookup },
  { name: 'set_plan', idempotent: true, lookup },
  { name: 'add_note' },
]

function slack(request: Request, user: string, team: string): Response {
  const token = request.headers.get('authorization')
  if (token === `Bearer ${userToken}`)
    return Response.json({ ok: true, team_id: team, user_id: user })
  expect(token).toBe(`Bearer ${botToken}`)
  return Response.json({ ok: true, team_id: 'T1', user_id: 'U9', bot_id: 'B9' })
}

function fakeEndpoints(user: string, team: string, settle: () => Promise<unknown>) {
  const mcp = new FakeMcpServer({
    onCall: () => textResult(JSON.stringify({ id: ref })),
    override: {
      'notifications/initialized': async () => {
        await settle()
        return new Response(null, { status: 202 })
      },
    },
  })
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    if (request.url === 'https://slack.com/api/auth.test') return slack(request, user, team)
    if (request.url === url || request.url === `${url}/stale`) return mcp.fetch(request)
    throw new Error(`Unexpected request to ${request.url}`)
  }
  return { fetch, mcp }
}

async function setup({
  tool = 'create_account',
  user = operatorId,
  team = 'T1',
  hasDefinition = true,
  key = crmKey,
  settleDuringLookup = false,
} = {}) {
  const table = await openTestTable()
  onTestFinished(() => table.drop())
  const { config, collaboration, integrity } = createStoragePorts(table.table)
  await collaboration.allowlist.add('C1', operatorId, 'admin')
  const callKey = 'original-call'
  const { id } = await integrity.planCall({
    runId: 'r',
    type: `crm.${tool}`,
    input,
    callKey,
    ...(tool === 'set_plan' ? { idempotencyKey: callKey } : {}),
  })
  await integrity.transitionOperation(id, { from: 'planned', to: 'in_flight' })
  await integrity.transitionOperation(id, { from: 'in_flight', to: 'uncertain' })

  const { mcp, fetch } = fakeEndpoints(user, team, async () => {
    if (settleDuringLookup)
      await integrity.transitionOperation(
        id,
        { from: 'uncertain', to: 'succeeded' },
        { externalRef: 'service-ref' },
      )
  })
  const definition = {
    id: 'crm',
    url,
    readTools: ['get_account'],
    writeTools,
    enabledWrites: writeTools.map(write => write.name),
  }
  let shellDefinitions: string | undefined
  if (hasDefinition) {
    await config.putConnector({ ...definition, keyRef: crmKeyRef, keyHint: crmKey.slice(-4) })
    shellDefinitions = JSON.stringify([
      { ...definition, url: `${url}/stale`, keyRef: 'OLD_CRM_KEY' },
    ])
  }
  const env: NodeJS.ProcessEnv = {
    STORAGE: 'dynamodb',
    DYNAMODB_TABLE: table.config.table,
    DYNAMODB_ENDPOINT: table.config.endpoint,
    SLACK_USER_TOKEN: userToken,
    SLACK_BOT_TOKEN: botToken,
    [crmKeyRef]: key,
    FOO_TAG_CONNECTORS: shellDefinitions,
    OLD_CRM_KEY: 'stale-key',
  }
  return {
    env,
    id,
    mcp,
    scan: table.scan,
    operation: () => integrity.getOperation(id),
    audit: () => integrity.listAudit(id),
    op: (...args: string[]) =>
      run(['op', String(id), ...args], { env, fetch, connectorFetch: fetch }),
  }
}

describe.skipIf(!testEndpoint())('agent op on DynamoDB', () => {
  it('links a verified reference using the stored Connector and its shell key', async () => {
    const { op, operation, audit, id, mcp } = await setup()
    const result = await op('link', ref)
    expect(result).toEqual({ code: 0, output: `operation ${id} linked to ${ref}: succeeded` })
    expect(result.output).not.toContain(crmKey)
    expect(await operation()).toMatchObject({ state: 'succeeded', externalRef: ref })
    expect(await audit()).toMatchObject([{ actor: operatorId, action: 'link', detail: ref }])
    expect(mcp.calls).toEqual(['get_account'])
    expect(mcp.requests.at(-1)).toMatchObject({ url, params: { arguments: { id: ref } } })
    expect(mcp.requests.at(-1)?.headers.get('authorization')).toBe(`Bearer ${crmKey}`)
  })

  it('leaves a verified link uncertain when DynamoDB denies the audit write', async () => {
    const { env, op, operation, audit, mcp } = await setup()
    const denied = { type: 'AccessDeniedException', message: 'audit write denied' }
    const { endpoint } = await fakeDynamo(
      { PutItem: denied, TransactWriteItems: denied },
      env['DYNAMODB_ENDPOINT'],
    )
    env['DYNAMODB_ENDPOINT'] = endpoint
    const before = await operation()
    expect(await op('link', ref)).toMatchObject({
      code: 1,
      output: expect.stringContaining('AccessDeniedException'),
    })
    expect(mcp.calls).toEqual(['get_account'])
    expect(await operation()).toEqual(before)
    expect(await audit()).toEqual([])
  })

  it.each([
    [
      'an unverified reference',
      {},
      {
        externalRef: 'other-9',
        output: /not found/,
        action: 'link-rejected',
        calls: ['get_account'],
      },
    ],
    [
      'no lookup tool',
      { tool: 'add_note' },
      { externalRef: ref, output: /no lookup tool/, action: 'link-unverifiable', calls: [] },
    ],
    [
      'no definition',
      { hasDefinition: false },
      {
        externalRef: ref,
        output: /no connector configured/,
        action: 'link-noconnector',
        calls: [],
      },
    ],
    [
      'no shell key',
      { key: '' },
      { externalRef: ref, output: /not found/, action: 'link-rejected', calls: [] },
    ],
  ] as const)(
    'leaves the operation unchanged with %s',
    async (_, options, { externalRef, output, action, calls }) => {
      const { op, operation, audit, mcp } = await setup(options)
      const before = await operation()
      expect(await op('link', externalRef)).toMatchObject({
        code: 1,
        output: expect.stringMatching(output),
      })
      expect(await operation()).toEqual(before)
      expect(await audit()).toMatchObject([{ actor: operatorId, action }])
      expect(mcp.calls).toEqual(calls)
    },
  )

  it('retries an idempotent write with the stored input on the same operation', async () => {
    const { op, operation, audit, id, mcp } = await setup({ tool: 'set_plan' })
    expect(await op('retry')).toEqual({ code: 0, output: `operation ${id} retried: succeeded` })
    expect(await operation()).toMatchObject({
      id,
      state: 'succeeded',
      idempotencyKey: 'original-call',
    })
    expect(await audit()).toMatchObject([
      { actor: operatorId, action: 'retry-started', detail: 'uncertain' },
      { actor: operatorId, action: 'retry', detail: 'succeeded' },
    ])
    expect(mcp.calls).toEqual(['set_plan'])
    expect(mcp.requests.at(-1)?.params).toMatchObject({ arguments: input })
  })

  it('leaves a retry uncertain and unsent when DynamoDB denies the audit write', async () => {
    const { env, op, operation, audit, mcp } = await setup({ tool: 'set_plan' })
    const denied = { type: 'AccessDeniedException', message: 'audit write denied' }
    const { endpoint } = await fakeDynamo(
      { PutItem: denied, TransactWriteItems: denied },
      env['DYNAMODB_ENDPOINT'],
    )
    env['DYNAMODB_ENDPOINT'] = endpoint
    const before = await operation()
    expect(await op('retry')).toMatchObject({
      code: 1,
      output: expect.stringContaining('AccessDeniedException'),
    })
    expect(mcp.requests).toEqual([])
    expect(await operation()).toEqual(before)
    expect(await audit()).toEqual([])
  })

  it('refuses a non-idempotent retry before contacting the Connector', async () => {
    const { op, operation, audit, mcp } = await setup()
    const before = await operation()
    expect(await op('retry')).toMatchObject({
      code: 1,
      output: expect.stringContaining('cannot be retried safely'),
    })
    expect(await operation()).toEqual(before)
    expect(await audit()).toMatchObject([{ actor: operatorId, action: 'retry-rejected' }])
    expect(mcp.requests).toEqual([])
  })

  it('refuses a retry without the stored Connector key and keeps the operation uncertain', async () => {
    const { op, operation, audit, mcp } = await setup({ tool: 'set_plan', key: '' })
    const before = await operation()
    const result = await op('retry')
    expect(result.code).toBe(1)
    expect(await operation()).toEqual(before)
    expect(result.output).toContain('key is unavailable for crm.set_plan')
    expect(await audit()).toMatchObject([{ actor: operatorId, action: 'retry-nokey' }])
    expect(mcp.requests).toEqual([])
  })

  it('audits a no-op if the service settles the operation during lookup', async () => {
    const { op, operation, audit, mcp } = await setup({ settleDuringLookup: true })
    expect(await op('link', ref)).toMatchObject({
      code: 1,
      output: expect.stringContaining('resolved concurrently'),
    })
    expect(await operation()).toMatchObject({ state: 'succeeded', externalRef: 'service-ref' })
    expect(await audit()).toMatchObject([{ actor: operatorId, action: 'link-noop' }])
    expect(mcp.calls).toEqual(['get_account'])
  })

  it.each([
    ['a non-admin', { user: 'U2' }, 'Only a channel admin can resolve operations.'],
    [
      'an unverifiable Slack user',
      { team: 'T2' },
      'Cannot verify a Slack user in the bot workspace.',
    ],
  ] as const)('refuses %s without changing any table items', async (_, options, output) => {
    const { op, scan, mcp } = await setup(options)
    const before = await scan()
    const result = await op('link', ref)
    const after = await scan()
    expect(after).toHaveLength(before.length)
    expect(after).toEqual(expect.arrayContaining(before))
    expect(mcp.requests).toEqual([])
    expect(result).toEqual({ code: 1, output })
  })
})
