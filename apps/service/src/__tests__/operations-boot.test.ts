import { describe, expect, it, vi } from 'vitest'
import type { WriteConnector } from '@learnn/connectors'
import {
  getOperation,
  markInFlight,
  recordPlanned,
  runIntegrityMigrations,
  settle,
} from '@learnn/integrity'
import { openTestDb } from '@learnn/shared/test-utils'
import { bootOperations, RECONCILE_INTERVAL_MS } from '../operations.js'

type Db = ReturnType<typeof openTestDb>

function op(db: Db, runId: string, type: string, to?: 'uncertain' | 'succeeded'): number {
  const id = recordPlanned(db, { runId, type, input: {}, idempotencyKey: `k-${runId}` })
  markInFlight(db, id)
  if (to) settle(db, id, to, to === 'succeeded' ? { externalRef: 'ref' } : {})
  return id
}

const connector = (outcome: 'succeeded' | 'unresolved'): WriteConnector => ({
  operations: ['issue.create', 'slack.post'],
  execute: async () => {
    throw new Error('recovery must never execute')
  },
  classifyError: () => 'uncertain',
  reconcile: async () => (outcome === 'succeeded' ? { outcome, externalRef: 'url' } : { outcome }),
  verifyRef: async () => true,
})

function rig() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const scheduled: { fn: () => void; ms: number }[] = []
  const connectorFor = (type: string) =>
    type === 'issue.create'
      ? connector('succeeded')
      : type === 'slack.post'
        ? connector('unresolved')
        : undefined
  const deps = {
    db,
    connectorFor,
    logger,
    every: (fn: () => void, ms: number) => void scheduled.push({ fn, ms }),
  }
  return { db, logger, scheduled, deps }
}

describe('bootOperations (recoverOnStartup boot wiring + reconcile trigger)', () => {
  it('a write left in_flight by the previous process becomes uncertain, then reconciles', async () => {
    const { db, deps } = rig()
    const crashed = op(db, 'r1', 'issue.create')
    await bootOperations(deps)
    expect(getOperation(db, crashed)?.state).toBe('succeeded')
  })

  it('blocks runs whose writes stay uncertain and tells the operator', async () => {
    const { db, deps, logger } = rig()
    op(db, 'r2', 'slack.post', 'uncertain')
    op(db, 'r3', 'issue.create', 'succeeded')
    const result = await bootOperations(deps)
    expect(result.blocked.map(b => b.runId)).toEqual(['r2'])
    expect(result.replayed).toEqual([])
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'recovery.blocked' }),
      expect.stringContaining('Run r2'),
    )
  })

  it('starts the periodic reconcile last, which settles later uncertain writes', async () => {
    const { db, deps, scheduled } = rig()
    await bootOperations(deps)
    expect(scheduled.map(s => s.ms)).toEqual([RECONCILE_INTERVAL_MS])
    const later = op(db, 'r4', 'issue.create', 'uncertain')
    scheduled[0]!.fn()
    await vi.waitFor(() => expect(getOperation(db, later)?.state).toBe('succeeded'))
  })
})
