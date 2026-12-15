import { describe, expect, it } from 'vitest'
import type { WriteConnector } from '@learnn/connectors'
import {
  getOperation,
  markInFlight,
  recordPlanned,
  runIntegrityMigrations,
  settle,
} from '@learnn/integrity'
import { openTestDb } from '@learnn/shared/test-utils'
import { reconcileUncertain } from './reconcile-uncertain.js'

function uncertain(db: ReturnType<typeof openTestDb>, type: string): number {
  const id = recordPlanned(db, { runId: 'r1', type, input: {}, idempotencyKey: `k${type}` })
  markInFlight(db, id)
  settle(db, id, 'uncertain')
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
    const found = uncertain(db, 'issue.create')
    const absent = uncertain(db, 'issue.comment')
    const lagging = uncertain(db, 'slack.post')
    const unknown = uncertain(db, 'linear.create')
    const byType: Record<string, WriteConnector> = {
      'issue.create': connector('succeeded'),
      'issue.comment': connector('failed'),
      'slack.post': connector('unresolved'),
    }
    const result = await reconcileUncertain(db, type => byType[type])
    expect(getOperation(db, found)?.state).toBe('succeeded')
    expect(getOperation(db, found)?.externalRef).toBe('https://github.com/o/r/issues/1')
    expect(getOperation(db, absent)?.state).toBe('failed')
    expect(getOperation(db, lagging)?.state).toBe('uncertain')
    expect(getOperation(db, unknown)?.state).toBe('uncertain')
    expect(result).toEqual({ settled: 2, remaining: 2 })
  })

  it('is a no-op without an operations table', async () => {
    expect(await reconcileUncertain(openTestDb(), () => undefined)).toEqual({
      settled: 0,
      remaining: 0,
    })
  })
})
