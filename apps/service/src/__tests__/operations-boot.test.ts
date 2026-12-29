import { describe, expect, it, vi } from 'vitest'
import type { WriteConnector } from '@learnn/connectors'
import { getOperation, markInFlight, recordPlanned, settle } from '@learnn/integrity'
import { bootOperations, RECONCILE_INTERVAL_MS } from '../operations.js'
import {
  openTestDb,
  runIntegrityMigrations,
  integrityStore,
  sqlitePorts,
} from '@learnn/storage-sqlite'

type Db = ReturnType<typeof openTestDb>

async function op(
  db: Db,
  runId: string,
  type: string,
  to?: 'uncertain' | 'succeeded',
): Promise<number> {
  const id = await recordPlanned(integrityStore(db), {
    runId,
    type,
    input: {},
    idempotencyKey: `k-${runId}`,
  })
  await markInFlight(integrityStore(db), id)
  if (to) await settle(integrityStore(db), id, to, to === 'succeeded' ? { externalRef: 'ref' } : {})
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
  const { integrity, collaboration } = sqlitePorts(db)
  const deps = {
    integrity,
    notices: collaboration.reads,
    connectorFor,
    logger,
    every: (fn: () => void, ms: number) => void scheduled.push({ fn, ms }),
  }
  return { db, logger, scheduled, deps, inputs: collaboration.inputs }
}

describe('bootOperations (recoverOnStartup boot wiring + reconcile trigger)', () => {
  it('a write left in_flight by the previous process becomes uncertain, then reconciles', async () => {
    const { db, deps } = rig()
    const crashed = await op(db, 'r1', 'issue.create')
    await bootOperations(deps)
    expect((await getOperation(integrityStore(db), crashed))?.state).toBe('succeeded')
  })

  it('blocks runs whose writes stay uncertain and tells the operator', async () => {
    const { db, deps, logger } = rig()
    await op(db, 'r2', 'slack.post', 'uncertain')
    await op(db, 'r3', 'issue.create', 'succeeded')
    const result = await bootOperations(deps)
    expect(result.blocked.map(b => b.runId)).toEqual(['r2'])
    expect(result.replayed).toEqual([])
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'recovery.blocked' }),
      expect.stringContaining('Run r2'),
    )
  })

  it('reports App refusals left uncertain by the previous process without resending', async () => {
    const { deps, logger, inputs } = rig()
    const key = { teamId: 'T1', channelId: 'C1', eventId: 'E1' }
    const message = { text: 'private request', authorId: 'U1', eventTs: '1.0', messageTs: '1.0' }
    await inputs.register({ ...key, ...message, threadTs: '1.0' })
    await inputs.rejectWithRepositoryNotice(key, 'denied')
    await bootOperations(deps)
    expect(logger.warn).not.toHaveBeenCalled()

    await inputs.claimRepositoryNotice(key, 'crashed')
    await bootOperations(deps)
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      {
        event: 'repository_notice.uncertain',
        notices: [{ ...key, threadTs: '1.0', claimedAt: expect.any(String) }],
      },
      expect.stringContaining('not resent'),
    )
    expect(await inputs.claimRepositoryNotice(key, 'other')).toBe(false)
  })

  it('starts the periodic reconcile last, which settles later uncertain writes', async () => {
    const { db, deps, scheduled } = rig()
    await bootOperations(deps)
    expect(scheduled.map(s => s.ms)).toEqual([RECONCILE_INTERVAL_MS])
    const later = await op(db, 'r4', 'issue.create', 'uncertain')
    scheduled[0]!.fn()
    await vi.waitFor(async () =>
      expect((await getOperation(integrityStore(db), later))?.state).toBe('succeeded'),
    )
  })

  it('asks for the connectors again before each pass, so new credentials apply (#177)', async () => {
    const { db, deps, scheduled } = rig()
    let current: 'unresolved' | 'succeeded' = 'unresolved'
    let inForce = connector(current)
    const refreshed = {
      ...deps,
      connectorFor: () => inForce,
      refresh: async () => void (inForce = connector(current)),
    }
    const write = await op(db, 'r5', 'issue.create', 'uncertain')
    await bootOperations(refreshed)
    expect((await getOperation(integrityStore(db), write))?.state).toBe('uncertain')
    current = 'succeeded'
    scheduled[0]!.fn()
    await vi.waitFor(async () =>
      expect((await getOperation(integrityStore(db), write))?.state).toBe('succeeded'),
    )
  })
})
