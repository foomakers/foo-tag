import { describe, it, expect } from 'vitest'
import { recoverOnStartup, type RecoverOnStartupDeps } from '../recover.js'
import { classifyRun } from '../classify.js'
import type { RecoverableRun } from '../replay.js'
import type { RecoveryBlock } from '../block.js'

type Ops = Record<string, { status: string; type?: string; detail?: string }[]>

function harness(runs: RecoverableRun[], ops: Ops = {}) {
  const log: string[] = []
  const started: { runId: string; inputIds: readonly string[] }[] = []
  const blocks: RecoveryBlock[] = []
  const preserved: Record<string, readonly string[]> = {}
  const notified: (readonly RecoveryBlock[])[] = []
  const deps: RecoverOnStartupDeps = {
    restoreProcesses: () => void log.push('processes'),
    loadRuns: () => (log.push('runs'), runs),
    operationsForRun: runId => {
      log.push('operations')
      const rows = (ops[runId] ?? []).map(o => ({ runId, type: o.type ?? 'save', ...o }))
      return { rows, hasExternalWrite: rows.length > 0 }
    },
    preserveInputs: (jobId, ids) => {
      log.push('inputs')
      preserved[jobId] = [...(preserved[jobId] ?? []), ...ids]
    },
    startRun: run => {
      started.push(run)
      return Promise.resolve()
    },
    persistBlock: block => void blocks.push(block),
    notifyBlocks: b => void notified.push(b),
    startScheduler: () => void log.push('scheduler'),
  }
  return { deps, log, started, blocks, preserved, notified }
}

const run = (runId: string, jobId = `j-${runId}`, extra: Partial<RecoverableRun> = {}) => ({
  runId,
  jobId,
  inputIds: [`${runId}-in1`, `${runId}-in2`],
  ...extra,
})

describe('classifyRun', () => {
  const deps = (rows: { status: string }[]) => ({
    operationsForRun: (runId: string) => ({
      rows: rows.map(r => ({ runId, type: 't', ...r })),
      hasExternalWrite: rows.length > 0,
    }),
  })
  it('no rows → replay', async () =>
    expect((await classifyRun(deps([]), 'r')).decision).toBe('replay'))
  it('committed write → block with writes', async () => {
    const c = await classifyRun(deps([{ status: 'verified' }]), 'r')
    expect(c.decision).toBe('block')
    expect(c.writes).toHaveLength(1)
  })
  it('uncertain write → block', async () =>
    expect((await classifyRun(deps([{ status: 'uncertain' }]), 'r')).decision).toBe('block'))
})

describe('recoverOnStartup crash-boundary matrix', () => {
  it('AC-1 fixed order: processes → runs → operations → inputs → scheduler', async () => {
    const h = harness([run('r1')])
    await recoverOnStartup(h.deps)
    expect(h.log).toEqual(['processes', 'runs', 'operations', 'inputs', 'scheduler'])
  })

  it('AC-1 fixed phases across runs: all operations, then all inputs, then replays', async () => {
    const h = harness([run('a'), run('b')])
    const startRun = h.deps.startRun
    h.deps.startRun = r => {
      h.log.push(`start:${r.runId}`)
      return startRun(r)
    }
    await recoverOnStartup(h.deps)
    expect(h.log).toEqual([
      'processes',
      'runs',
      'operations',
      'operations',
      'inputs',
      'inputs',
      'start:a',
      'start:b',
      'scheduler',
    ])
  })

  it('AC-2 crash before write: replayed with the same input ids', async () => {
    const r = run('r1')
    const h = harness([r])
    const result = await recoverOnStartup(h.deps)
    expect(result.replayed).toEqual(['r1'])
    expect(h.started).toEqual([{ runId: 'r1', jobId: 'j-r1', inputIds: r.inputIds }])
    expect(h.blocks).toEqual([])
  })

  it('idempotency: a second boot replays with identical input ids', async () => {
    const r = run('r1')
    const h = harness([r])
    await recoverOnStartup(h.deps)
    await recoverOnStartup(h.deps)
    expect(h.started[0]?.inputIds).toEqual(h.started[1]?.inputIds)
    expect(h.started[1]?.inputIds).toEqual(r.inputIds)
  })

  it('AC-3 crash after write: blocked, never replayed, writes listed', async () => {
    const h = harness([run('r1')], { r1: [{ status: 'verified', type: 'save' }] })
    const result = await recoverOnStartup(h.deps)
    expect(h.started).toEqual([])
    expect(result.blocked).toHaveLength(1)
    expect(h.blocks[0]).toMatchObject({ kind: 'uncertain_operation', runId: 'r1' })
    expect(h.blocks[0]?.writes).toHaveLength(1)
  })

  it('crash during save: uncertain operation blocks, never replays', async () => {
    const h = harness([run('r1')], { r1: [{ status: 'uncertain', detail: 'k1' }] })
    await recoverOnStartup(h.deps)
    expect(h.started).toEqual([])
    expect(h.blocks).toHaveLength(1)
  })

  it('AC-4 no accepted input lost: preserved for replayed and blocked runs', async () => {
    const a = run('a')
    const b = run('b')
    const h = harness([a, b], { b: [{ status: 'verified' }] })
    await recoverOnStartup(h.deps)
    expect(h.preserved).toEqual({ 'j-a': a.inputIds, 'j-b': b.inputIds })
  })

  it('AC-5 notifies once with the blocked runs; silent when none', async () => {
    const h = harness([run('a'), run('b')], { b: [{ status: 'verified' }] })
    await recoverOnStartup(h.deps)
    expect(h.notified).toHaveLength(1)
    expect(h.notified[0]?.map(b => b.runId)).toEqual(['b'])
    const quiet = harness([run('a')])
    await recoverOnStartup(quiet.deps)
    expect(quiet.notified).toEqual([])
  })

  it('mixed batch: no-write replays while write runs block, independently', async () => {
    const h = harness([run('a'), run('b'), run('c')], { b: [{ status: 'verified' }] })
    const result = await recoverOnStartup(h.deps)
    expect(result.replayed).toEqual(['a', 'c'])
    expect(result.blocked.map(b => b.runId)).toEqual(['b'])
  })

  it('crash during recovery: failure leaves the scheduler stopped; the next boot completes', async () => {
    const h = harness([run('a'), run('b')])
    let calls = 0
    const startRun = h.deps.startRun
    h.deps.startRun = r => (++calls === 2 ? Promise.reject(new Error('crash')) : startRun(r))
    await expect(recoverOnStartup(h.deps)).rejects.toThrow('crash')
    expect(h.log).not.toContain('scheduler')
    await recoverOnStartup(h.deps)
    expect(h.log).toContain('scheduler')
    expect(h.started.map(s => s.runId)).toEqual(['a', 'a', 'b'])
    expect(h.started[0]?.inputIds).toEqual(h.started[1]?.inputIds)
  })

  it('already-blocked run is not re-blocked on a second boot but still reported', async () => {
    const h = harness([run('a', 'j-a', { blocked: true })], { a: [{ status: 'verified' }] })
    const result = await recoverOnStartup(h.deps)
    expect(h.blocks).toEqual([])
    expect(result.blocked).toHaveLength(1)
  })

  it('one active run per job: later runs of the same job are skipped', async () => {
    const h = harness([run('a', 'j'), run('b', 'j')])
    const result = await recoverOnStartup(h.deps)
    expect(result.replayed).toEqual(['a'])
    expect(result.skipped).toEqual(['b'])
    expect(h.preserved.j).toEqual(['a-in1', 'a-in2', 'b-in1', 'b-in2'])
    expect(h.started.map(r => r.runId)).toEqual(['a'])
  })

  it('skipped run with external writes: inputs preserved, blocked + reported, never replayed', async () => {
    const h = harness([run('a', 'j'), run('b', 'j')], { b: [{ status: 'verified' }] })
    const result = await recoverOnStartup(h.deps)
    expect(h.preserved.j).toEqual(['a-in1', 'a-in2', 'b-in1', 'b-in2'])
    expect(result.replayed).toEqual(['a'])
    expect(result.skipped).toEqual(['b'])
    expect(result.blocked.map(b => b.runId)).toEqual(['b'])
    expect(h.blocks.map(b => b.runId)).toEqual(['b'])
    expect(h.notified[0]?.map(b => b.runId)).toEqual(['b'])
    expect(h.started.map(r => r.runId)).toEqual(['a'])
  })
})
