import { describe, expect, it } from 'vitest'
import type { WriteConnector } from '@learnn/connectors'
import { getOperation, markInFlight, recordPlanned, settle } from '@learnn/integrity'
import { reconcileUncertain } from './reconcile-uncertain.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

async function uncertain(db: ReturnType<typeof openTestDb>, type: string): Promise<number> {
  const id = await recordPlanned(integrityStore(db), {
    runId: 'r1',
    type,
    input: {},
    idempotencyKey: `k${type}`,
  })
  await markInFlight(integrityStore(db), id)
  await settle(integrityStore(db), id, 'uncertain')
  return id
}

const connector = (outcome: 'succeeded' | 'failed' | 'unresolved'): WriteConnector => ({
  operations: ['issue.create'],
  execute: async () => {
    throw new Error('reconcile must never execute')
  },
  classifyError: () => 'uncertain',
  reconcile: async () =>
    outcome === 'succeeded'
      ? { outcome, externalRef: 'https://github.com/o/r/issues/1' }
      : { outcome },
  verifyRef: async () => true,
})

describe('reconcileUncertain', () => {
  it('settles each uncertain op through its connector, leaves the rest uncertain', async () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    const found = await uncertain(db, 'issue.create')
    const absent = await uncertain(db, 'issue.comment')
    const lagging = await uncertain(db, 'slack.post')
    const unknown = await uncertain(db, 'linear.create')
    const byType: Record<string, WriteConnector> = {
      'issue.create': connector('succeeded'),
      'issue.comment': connector('failed'),
      'slack.post': connector('unresolved'),
    }
    const result = await reconcileUncertain(integrityStore(db), type => byType[type])
    expect((await getOperation(integrityStore(db), found))?.state).toBe('succeeded')
    expect((await getOperation(integrityStore(db), found))?.externalRef).toBe(
      'https://github.com/o/r/issues/1',
    )
    expect((await getOperation(integrityStore(db), absent))?.state).toBe('failed')
    expect((await getOperation(integrityStore(db), lagging))?.state).toBe('uncertain')
    expect((await getOperation(integrityStore(db), unknown))?.state).toBe('uncertain')
    expect(result).toEqual({ settled: 2, remaining: 2 })
  })

  it('is a no-op without an operations table', async () => {
    expect(await reconcileUncertain(integrityStore(openTestDb()), () => undefined)).toEqual({
      settled: 0,
      remaining: 0,
    })
  })
})
