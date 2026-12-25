import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IntegrityStore } from '@learnn/shared'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { FakeReplica, integrityStore, openDb, runIntegrityMigrations } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { run } from '../index.js'
import type { Deps } from '../probes.js'

const now = new Date('2026-01-01T01:00:00Z')
const keyRef = 'connector/crm:1'
const definition = {
  id: 'crm',
  url: 'https://crm.example.com/mcp',
  readTools: ['get_account'],
  writeTools: [{ name: 'set_plan', idempotent: true }],
  enabledWrites: ['set_plan'],
  keyRef,
  keyHint: 'test',
}
const fetch = async () => ({ status: 200, json: async () => ({}) })
const status = (env: NodeJS.ProcessEnv, replica?: Deps['replica']) =>
  run(['status'], { env, fetch, now, replica })

async function setupDynamo() {
  const table = await openTestTable()
  onTestFinished(() => table.drop())
  const { config, integrity } = createStoragePorts(table.table)
  return {
    env: {
      STORAGE: 'dynamodb',
      DYNAMODB_TABLE: table.config.table,
      DYNAMODB_ENDPOINT: table.config.endpoint,
    },
    config,
    integrity,
    scan: table.scan,
  }
}

function setupSqlite() {
  const directory = mkdtempSync(join(tmpdir(), 'agent-status-parity-'))
  const path = join(directory, 'app.db')
  const db = openDb(path)
  onTestFinished(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  runIntegrityMigrations(db)
  return {
    env: {
      DB_PATH: path,
      SLACK_BOT_TOKEN: 'bot-token',
      SLACK_APP_TOKEN: 'app-token',
      SLACK_SIGNING_SECRET: 'signing-secret',
      SLACK_BOT_USER_ID: 'U1',
      SLACK_BOT_NAME: 'bot',
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_MODEL: 'test-model',
      FOO_TAG_CHANNEL_ID: 'C1',
      FOO_TAG_REPO: 'org/repo',
      GITHUB_TOKEN: 'test-token',
      SANDBOX_PROVIDER: 'managed-agents',
    },
    integrity: integrityStore(db),
  }
}

async function seedUncertain(store: IntegrityStore) {
  const { id } = await store.planCall({
    runId: 'r',
    type: 'crm.set_plan',
    callKey: 'original-call',
    idempotencyKey: 'original-call',
  })
  await store.transitionOperation(id, { from: 'planned', to: 'in_flight' })
  await store.transitionOperation(id, { from: 'in_flight', to: 'uncertain' })
  return id
}

const uncertainLines = (output: string) =>
  output
    .split('\n')
    .filter(line => /^(uncertain operations:|:warning: \d+ uncertain operation|• #)/.test(line))

describe.skipIf(!testEndpoint())('agent status on DynamoDB', () => {
  it('reports zero uncertain operations on an empty table without SQLite settings', async () => {
    const { env, scan } = await setupDynamo()
    const result = await status(env)
    expect(result).toMatchObject({
      code: 0,
      output: expect.stringContaining('uncertain operations: 0'),
    })
    expect(uncertainLines(result.output)).toEqual(['uncertain operations: 0'])
    expect(await scan()).toEqual([])
  })

  it('lists the operation id and commands as on SQLite', async () => {
    const dynamo = await setupDynamo()
    await dynamo.config.putConnector({
      ...definition,
      writeTools: [
        { ...definition.writeTools[0]!, lookup: { tool: 'get_account', args: { id: '{ref}' } } },
      ],
    })
    const sqlite = setupSqlite()
    const id = await seedUncertain(dynamo.integrity)
    expect(await seedUncertain(sqlite.integrity)).toBe(id)
    const expected = await status(sqlite.env)
    expect(expected.code).toBe(0)
    const lines = uncertainLines(expected.output)
    expect(lines).toContain('uncertain operations: 1')
    expect(lines).toContain(
      `• #${id} \`crm.set_plan\` — \`agent op ${id} retry\` or \`agent op ${id} link <external-ref>\``,
    )

    const result = await status({ ...dynamo.env, [keyRef]: 'test-key' })
    expect(result).toMatchObject({ code: 0, output: expect.stringContaining(lines.join('\n')) })
    expect(uncertainLines(result.output)).toEqual(lines)
  })

  it.each(['definition', 'key'] as const)(
    'omits both commands without the stored Connector %s',
    async missing => {
      const { env, config, integrity } = await setupDynamo()
      const id = await seedUncertain(integrity)
      if (missing === 'key') await config.putConnector(definition)

      const result = await status({ ...env, [keyRef]: missing === 'definition' ? 'test-key' : ' ' })
      expect(result.code).toBe(0)
      expect(uncertainLines(result.output)).toContain(
        `• #${id} \`crm.set_plan\` — Connector unavailable`,
      )
    },
  )

  it('omits the link command when the stored Connector has no lookup', async () => {
    const dynamo = await setupDynamo()
    const sqlite = setupSqlite()
    const id = await seedUncertain(dynamo.integrity)
    await seedUncertain(sqlite.integrity)
    await dynamo.config.putConnector(definition)
    const result = await status({ ...sqlite.env, ...dynamo.env, [keyRef]: 'test-key' })
    expect(result).toMatchObject({
      code: 0,
      output: expect.stringContaining(
        `• #${id} \`crm.set_plan\` — \`agent op ${id} retry\` (no lookup)`,
      ),
    })
    expect(result.output).not.toContain(`agent op ${id} link`)
  })

  it('omits retry when a previously keyed write is no longer enabled', async () => {
    const { env, config, integrity } = await setupDynamo()
    const id = await seedUncertain(integrity)
    await config.putConnector({ ...definition, enabledWrites: [] })

    const result = await status({ ...env, [keyRef]: 'test-key' })
    expect(result.code).toBe(0)
    expect(uncertainLines(result.output)).toContain(
      `• #${id} \`crm.set_plan\` — no lookup: check by hand`,
    )
  })

  it('reports backup age as unavailable with inherited SQLite replica settings', async () => {
    const { env } = await setupDynamo()
    const sqlite = setupSqlite()
    const replica = new FakeReplica({ points: [{ id: 'g', at: new Date('2026-01-01T00:30:00Z') }] })
    const points = vi.spyOn(replica, 'points')
    const result = await status(
      { ...sqlite.env, ...env, LITESTREAM_CONFIG: 'litestream.yml' },
      replica,
    )
    expect(result).toMatchObject({
      code: 0,
      output: expect.stringContaining('last backup age: not available'),
    })
    expect(points).not.toHaveBeenCalled()
  })
})
