import { tmpdir } from 'node:os'
import { ConnectorStateStore } from '@learnn/connectors'
import { describe, it, expect } from 'vitest'
import { RunTracker } from '@learnn/execution'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import type { SkillSet } from '@learnn/execution'
import { Admission, SKILL_RUN_CAP, type Resources } from '../admission.js'
import {
  handleSkillCommand,
  runSkillJob,
  SandboxSkillExecutor,
  startSkillAdmission,
  type SkillJob,
} from '../skills/dispatch.js'
import { FakeSkillExecutor, RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { recordingLogger } from '../test-utils/recording-logger.js'
import { openTestDb, type Db, sessionStore } from '@learnn/storage-sqlite'

const ROOMY: Resources = { freeDiskBytes: 1e12, freeMemoryBytes: 1e12 }

const skills: SkillSet = {
  runnable: [
    {
      name: 'refine',
      path: '.agents/skills/refine/SKILL.md',
      frontmatter: { name: 'refine', description: 'd', connectors: [], levels: [] },
    },
  ],
  errors: [],
}

/** A start fn whose runs finish only when the test says so. */
function gate() {
  const started: Array<{ ref: string; fromQueue: boolean }> = []
  const finish = new Map<string, () => void>()
  const start = (job: { ref: string }, fromQueue: boolean): Promise<void> => {
    started.push({ ref: job.ref, fromQueue })
    return new Promise<void>(resolve => finish.set(job.ref, resolve))
  }
  return { started, start, finish: (ref: string) => finish.get(ref)?.() }
}

function make(
  opts: { db?: Db; tracker?: RunTracker; resources?: Resources; g?: ReturnType<typeof gate> } = {},
) {
  const g = opts.g ?? gate()
  const db = opts.db ?? openTestDb()
  const tracker = opts.tracker ?? new RunTracker()
  const resources = { current: opts.resources ?? ROOMY }
  const admission = new Admission<{ n: number }>({
    store: sessionStore(db),
    tracker,
    limits: { minDiskBytes: 100, minMemoryBytes: 100 },
    resources: () => resources.current,
    start: g.start,
  })
  return { admission, db, tracker, g, resources }
}
const job = (ref: string, kind: 'skill' | 'coordinator' = 'skill') => ({
  ref,
  kind,
  payload: { n: 1 },
})
const tick = () => new Promise<void>(r => setImmediate(r))

describe('Admission', () => {
  it('starts immediately under the cap with no queue (AC-1)', async () => {
    const { admission, g } = make()
    const out = await admission.submit(job('a'))
    expect(out.kind).toBe('started')
    expect(g.started).toEqual([{ ref: 'a', fromQueue: false }])
    expect(await admission.queuedCount()).toBe(0)
  })

  it('queues FIFO with a position once 4 skill runs are active (AC-2)', async () => {
    const { admission } = make()
    for (const r of ['1', '2', '3', '4'])
      expect((await admission.submit(job(r))).kind).toBe('started')
    expect(await admission.submit(job('5'))).toEqual({ kind: 'queued', position: 1 })
    expect(await admission.submit(job('6'))).toEqual({ kind: 'queued', position: 2 })
    expect(SKILL_RUN_CAP).toBe(4)
  })

  it('admits the queue head when a run finishes (AC-3)', async () => {
    const { admission, g } = make()
    for (const r of ['1', '2', '3', '4', '5', '6']) await admission.submit(job(r))
    g.finish('2')
    await tick()
    expect(g.started.at(-1)).toEqual({ ref: '5', fromQueue: true })
    expect(await admission.queuedRefs()).toEqual(['6'])
    g.finish('1')
    await tick()
    expect(g.started.at(-1)).toEqual({ ref: '6', fromQueue: true })
    expect(await admission.queuedCount()).toBe(0)
  })

  it('a failing run still frees its slot', async () => {
    const tracker = new RunTracker()
    const db = openTestDb()
    const started: string[] = []
    const admission = new Admission<unknown>({
      store: sessionStore(db),
      tracker,
      limits: { minDiskBytes: 0, minMemoryBytes: 0 },
      resources: () => ROOMY,
      start: async ref => {
        started.push(ref.ref)
        if (ref.ref === '1') throw new Error('boom')
      },
      cap: 1,
    })
    const first = await admission.submit({ ref: '1', kind: 'skill', payload: {} })
    await admission.submit({ ref: '2', kind: 'skill', payload: {} })
    if (first.kind === 'started') await expect(first.done).rejects.toThrow('boom')
    await tick()
    expect(started).toEqual(['1', '2'])
  })

  it('refuses visibly when disk or memory is below the limit and enqueues nothing (AC-4)', async () => {
    const { admission, g, resources } = make()
    resources.current = { freeDiskBytes: 99, freeMemoryBytes: 1e12 }
    expect((await admission.submit(job('a'))).kind).toBe('refused')
    resources.current = { freeDiskBytes: 1e12, freeMemoryBytes: 99 }
    expect((await admission.submit(job('b'))).kind).toBe('refused')
    resources.current = { freeDiskBytes: 100, freeMemoryBytes: 100 }
    expect((await admission.submit(job('c'))).kind).toBe('started')
    expect(g.started.map(s => s.ref)).toEqual(['c'])
    expect(await admission.queuedCount()).toBe(0)
  })

  it('refuses even at the cap rather than queuing unservable work', async () => {
    const { admission, resources } = make()
    for (const r of ['1', '2', '3', '4']) await admission.submit(job(r))
    resources.current = { freeDiskBytes: 0, freeMemoryBytes: 0 }
    expect((await admission.submit(job('5'))).kind).toBe('refused')
    expect(await admission.queuedCount()).toBe(0)
  })

  it('counts the coordinator separately and never blocks it at the cap (AC-5)', async () => {
    const { admission, tracker } = make()
    for (const r of ['1', '2', '3', '4']) await admission.submit(job(r))
    expect((await admission.submit(job('c', 'coordinator'))).kind).toBe('started')
    expect(tracker.counts()).toEqual({ skill: 4, coordinator: 1 })
    expect(await admission.queuedCount()).toBe(0)
  })

  it('a running coordinator does not take a skill slot', async () => {
    const { admission } = make()
    await admission.submit(job('c', 'coordinator'))
    for (const r of ['1', '2', '3', '4'])
      expect((await admission.submit(job(r))).kind).toBe('started')
  })

  it('r2-5 shares one coordinator slot across overlapping submissions', async () => {
    const { admission, tracker, g } = make()
    await admission.submit(job('one', 'coordinator'))
    await admission.submit(job('two', 'coordinator'))
    expect(tracker.counts().coordinator).toBe(1)
    expect(g.started.map(s => s.ref)).toEqual(['one'])
    g.finish('one')
    await tick()
    expect(g.started.map(s => s.ref)).toEqual(['one', 'two'])
    g.finish('two')
    await tick()
    expect(tracker.counts().coordinator).toBe(0)
  })

  it('never exceeds 4 skill runs under a burst at the cap boundary', async () => {
    const { admission, tracker } = make()
    const outcomes = []
    for (let i = 0; i < 12; i++) outcomes.push(await admission.submit(job(`j${i}`)))
    expect(outcomes.filter(o => o.kind === 'started')).toHaveLength(4)
    expect(tracker.counts().skill).toBe(4)
    expect(
      outcomes.filter(o => o.kind === 'queued').map(o => (o as { position: number }).position),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('cancelling a queued job removes it and shifts successors up', async () => {
    const { admission } = make()
    for (const r of ['1', '2', '3', '4', '5', '6', '7']) await admission.submit(job(r))
    expect(await admission.cancel('5')).toBe(true)
    expect(await admission.cancel('5')).toBe(false)
    expect(await admission.queuedRefs()).toEqual(['6', '7'])
    expect(await admission.submit(job('8'))).toEqual({ kind: 'queued', position: 3 })
  })

  it('restores the queue in original FIFO order after a restart (AC-7)', async () => {
    const db = openTestDb()
    const before = make({ db })
    for (const r of ['1', '2', '3', '4', 'q1', 'q2', 'q3']) await before.admission.submit(job(r))
    expect(await before.admission.queuedRefs()).toEqual(['q1', 'q2', 'q3'])

    // "restart": new tracker (no active runs) + new Admission over the same database
    const after = make({ db })
    expect(await after.admission.queuedRefs()).toEqual(['q1', 'q2', 'q3'])
    await after.admission.drain()
    expect(after.g.started.map(s => s.ref)).toEqual(['q1', 'q2', 'q3'])
    expect(after.g.started.every(s => s.fromQueue)).toBe(true)
    expect(await after.admission.queuedCount()).toBe(0)
  })

  it('restore after a restart respects the cap on a backlog', async () => {
    const db = openTestDb()
    const before = make({ db })
    for (let i = 0; i < 9; i++) await before.admission.submit(job(`j${i}`))
    const after = make({ db })
    await after.admission.drain()
    expect(after.g.started).toHaveLength(4)
    expect(await after.admission.queuedRefs()).toEqual(['j8'])
  })

  it('r1-2 keeps the head recoverable up to executor handoff and never replays accepted work', async () => {
    const { db, admission } = make()
    for (const ref of ['1', '2', '3', '4', 'waiting']) await admission.submit(job(ref))
    const g = gate()
    const handoff: string[][] = []
    const restored = make({
      db,
      g: {
        ...g,
        async start(job, fromQueue) {
          handoff.push(await sessionStore(db).queuedRefs())
          return g.start(job, fromQueue)
        },
      },
    })
    await restored.admission.drain()
    expect(handoff).toEqual([['waiting']])
    expect(g.started).toEqual([{ ref: 'waiting', fromQueue: true }])
    const restart = make({ db })
    await restart.admission.drain()
    expect(restart.g.started).toEqual([])
    g.finish('waiting')
    await tick()
  })

  it('r1-2 a rolled-back handoff cannot start a sandbox or send a start notice', async () => {
    const db = openTestDb()
    const publisher = new RecordingPublisher()
    const provider = new InMemoryFakeSandboxProvider()
    const deps = {
      store: sessionStore(db),
      connectorState: new ConnectorStateStore(db),
      dataDir: tmpdir(),
      publisher,
      executor: new SandboxSkillExecutor(provider),
      channels: [{ channelId: 'C1', repo: 'o/r' }],
      skills,
      botName: 'tagbot',
      logger: recordingLogger().logger,
      limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    }
    const payload: SkillJob = {
      repo: 'o/r',
      channelId: 'C1',
      threadTs: 'T1',
      input: 'work',
      skill: 'refine',
      grants: { connectors: [], levels: [] },
    }
    db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)').run(
      'pending',
      JSON.stringify(payload),
    )
    db.exec(
      "CREATE TRIGGER fail BEFORE DELETE ON queued_jobs BEGIN SELECT RAISE(ABORT, 'rollback queue'); END",
    )
    try {
      await expect(startSkillAdmission(deps)).rejects.toThrow('rollback queue')
      await tick()
      expect(provider.startedChannels).toEqual([])
      expect(publisher.replies).toEqual([])
      db.exec('DROP TRIGGER fail')
      const restored = await startSkillAdmission(deps)
      await tick()
      expect(provider.startedChannels).toEqual(['C1'])
      expect(await restored.queuedCount()).toBe(0)
      await provider.complete('fake-job-1')
      await tick()
    } finally {
      db.close()
    }
  })

  it('the freed slot goes to the queue head, so a newcomer queues', async () => {
    const { admission, g } = make()
    for (const r of ['1', '2', '3', '4', '5']) await admission.submit(job(r))
    g.finish('1')
    await tick()
    expect(g.started.at(-1)?.ref).toBe('5')
    expect(await admission.submit(job('6'))).toEqual({ kind: 'queued', position: 1 })
  })
})

describe('skill dispatch through admission (integration)', () => {
  function wire(res: Resources = ROOMY) {
    const publisher = new RecordingPublisher()
    const executor = new FakeSkillExecutor()
    const db = openTestDb()
    const releases: Array<() => void> = []
    const slow = {
      run: (i: Parameters<FakeSkillExecutor['run']>[0]) =>
        new Promise<void>(r => releases.push(r)).then(() => executor.run(i)),
    }
    const base = { executor: slow, publisher, botName: 'tagbot' }
    const admission = new Admission<SkillJob>({
      store: sessionStore(db),
      tracker: new RunTracker(),
      limits: { minDiskBytes: 100, minMemoryBytes: 100 },
      resources: () => res,
      start: (j, fromQueue) => runSkillJob(base, j.payload, fromQueue),
    })
    const deps = {
      skills,
      ...base,
      inputs: { pendingCount: () => 0 },
      logger: recordingLogger().logger,
      admission,
    }
    return { deps, publisher, admission, releases, executor }
  }
  const ctx = (t: string) => ({ channelId: 'C1', threadTs: t, repo: 'r/r' })

  it('posts "Queued, position N" in the job thread, then a start update when admitted (AC-2/3)', async () => {
    const w = wire()
    const running = [1, 2, 3, 4].map(i => handleSkillCommand(w.deps, ctx(`T${i}`), 'run refine: x'))
    await tick()
    await handleSkillCommand(w.deps, ctx('T5'), 'run refine: y')
    await handleSkillCommand(w.deps, ctx('T6'), 'run refine: z')
    expect(w.publisher.replies.map(r => [r.threadTs, r.text])).toEqual([
      ['T5', expect.stringContaining('Queued, position 1')],
      ['T6', expect.stringContaining('Queued, position 2')],
    ])

    w.releases[0]?.()
    await running[0]
    await tick()
    const t5 = w.publisher.replies.filter(r => r.threadTs === 'T5').map(r => r.text)
    expect(t5[1]).toContain('started')
    expect(w.releases).toHaveLength(5) // the queued head's executor run began
  })

  it('states capacity in the thread and runs nothing when over the disk/memory limit (AC-4)', async () => {
    const w = wire({ freeDiskBytes: 1, freeMemoryBytes: 1 })
    expect(await handleSkillCommand(w.deps, ctx('T1'), 'run refine: x')).toBe(true)
    expect(w.publisher.replies).toHaveLength(1)
    expect(w.publisher.replies[0]?.text).toContain('at capacity')
    expect(w.releases).toHaveLength(0)
    expect(await w.admission.queuedCount()).toBe(0)
  })
})
