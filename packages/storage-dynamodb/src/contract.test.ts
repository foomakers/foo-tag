import { describeStorageContract } from '@learnn/shared/storage/contract'
import type { StorageHandle } from '@learnn/shared'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DynamoInputStore, inputSk } from './collab-inputs.js'
import { Table } from './client.js'
import { createStoragePorts } from './index.js'
import { P } from './keys.js'
import { openTestTable, testEndpoint } from './test-utils.js'

/** A fresh table per test on DynamoDB Local; skips only when the endpoint is unset locally. */
export async function dynamoHandle(): Promise<StorageHandle> {
  const t = await openTestTable()
  return { ports: createStoragePorts(t.table), close: () => t.drop() }
}

describe.skipIf(!testEndpoint())('dynamodb contract', () => {
  describeStorageContract(dynamoHandle)

  it('retains a rotation between the subscription read and conditional write at identical prices', async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(drop)
    const { config, session } = createStoragePorts(table)
    const edit = { id: 'opencode-go' as const, on: true, models: ['first'] }
    await config.saveSubscription({ ...edit, keyRef: 'provider/opencode-go:1', keyHint: 'aaaa' })
    const rotated = { ...edit, keyRef: 'provider/opencode-go:2', keyHint: 'bbbb' }
    class RotateBeforePut extends Table {
      rotated = false
      override async put(...args: Parameters<Table['put']>) {
        if (!this.rotated) {
          await config.saveSubscription(rotated)
          this.rotated = true
        }
        return super.put(...args)
      }
    }
    const writer = new RotateBeforePut(table.doc, table.name)
    await createStoragePorts(writer).config.saveSubscription({ ...edit, models: ['second'] })
    expect(writer.rotated).toBe(true)
    expect(await config.getSubscription(edit.id)).toEqual({ ...rotated, models: ['second'] })
    for (const model of ['first', 'second'])
      expect(await session.getTariff(model, edit.id)).toEqual({
        inputMicroPerToken: 0,
        outputMicroPerToken: 0,
      })
  })

  it('backfills legacy history idempotently and reads the canonical revision', async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(drop)
    const store = new DynamoInputStore(table)
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '9.0' }
    const legacy = { ...thread, eventId: 'legacy', authorId: 'U1', eventTs: '9.2' }
    const row = {
      ...legacy,
      pk: P.inputs,
      sk: inputSk(legacy),
      id: 1,
      text: 'old text',
      state: 'completed',
    }
    await table.put(row)
    await store.backfillHistory()
    await table.put({ ...row, text: 'current text' })
    await store.backfillHistory()

    const history = {
      ...thread,
      before: { eventTs: '10.0', eventId: 'current', inputId: 2 },
      pageSize: 1,
    }
    expect(await Array.fromAsync(store.readDeliveredHistory(history))).toEqual([
      { ...legacy, text: 'current text' },
    ])
    await table.put({ ...row, revokedAt: '2026-01-01' })
    expect(await Array.fromAsync(store.readDeliveredHistory(history))).toEqual([])
  })

  it('lets DynamoDB TTL collect expired console sessions (epoch seconds)', async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(drop)
    await createStoragePorts(table).collaboration.consoleIdentity.createSession({
      tokenHash: 'h',
      userId: 'u',
      expiresAt: 1_700_000_000_500,
    })
    expect((await table.get(P.consoleSessions, 'h'))?.['ttl']).toBe(1_700_000_001)
  })

  it('serves the dashboard from Query and Get only, never reading chat or operation text (#160)', async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(drop)
    const { collaboration, session, execution, integrity, connectors } = createStoragePorts(table)
    const sent: { command: string; input: string }[] = []
    table.doc.middlewareStack.add(
      (next, context) => args => {
        sent.push({ command: String(context['commandName']), input: JSON.stringify(args.input) })
        return next(args)
      },
      { step: 'initialize' },
    )
    const at = new Date('2026-12-24T10:00:00Z')
    await collaboration.reads.inputTraces()
    await collaboration.identityLinks.listLinks()
    await collaboration.orgRoles.isOrgAdmin('g-1')
    await session.threadRuns()
    await session.providerMonths('2026-12')
    await session.capAlerts('2026-12')
    await session.activeBlocks('2026-12-24')
    await execution.runCheckpoints.active()
    await integrity.failuresSince(at)
    await connectors.state.list()

    expect(sent.length).toBeGreaterThanOrEqual(10)
    expect([...new Set(sent.map(s => s.command))].sort()).toEqual([
      'GetItemCommand',
      'QueryCommand',
    ])
    const textOf = { INPUTS: 'text', OPS: 'input', RUN_CHECKPOINTS: 'body' }
    for (const [partition, attribute] of Object.entries(textOf)) {
      const read = sent.filter(s => s.input.includes(`"${partition}"`))
      expect(read).toHaveLength(1)
      expect(read[0]?.input).toContain('"Select":"SPECIFIC_ATTRIBUTES"')
      expect(read[0]?.input).toContain('ProjectionExpression')
      expect(read[0]?.input).not.toContain(`"${attribute}"`)
    }
  })
})
