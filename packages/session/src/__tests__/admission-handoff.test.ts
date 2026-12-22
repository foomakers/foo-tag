import { ConnectorStateStore } from '@learnn/connectors'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  DockerLifecycle,
  DockerPiSandboxProvider,
  ManagedAgentsSandboxProvider,
} from '@learnn/execution'
import {
  FakeDockerRuntime,
  FakeManagedAgentsSdk,
  fakeProviderProxies,
  InMemoryFakeSandboxProvider,
} from '@learnn/execution/test-utils'
import { type ConversationPublisher } from '@learnn/shared'
import { openDb, openTestDb, sessionStore } from '@learnn/storage-sqlite'
import {
  handleSkillCommand,
  SandboxSkillExecutor,
  startSkillAdmission,
  type SkillJob,
} from '../skills/dispatch.js'
import { readActiveSkillRuns } from '../read/runs.js'
import { FakeSkillExecutor, RecordingPublisher, recordingLogger } from '../test-utils/index.js'

const over = (db: ReturnType<typeof openDb>) => ({
  store: sessionStore(db),
  connectorState: new ConnectorStateStore(db),
  dataDir: tmpdir(),
})

function waiting(...refs: string[]) {
  const db = openTestDb()
  for (const ref of refs) {
    const job: SkillJob = {
      channelId: 'C1',
      threadTs: ref,
      repo: 'o/r',
      skill: 'refine',
      input: ref,
      grants: { connectors: [], levels: [] },
    }
    db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)').run(
      ref,
      JSON.stringify(job),
    )
  }
  return {
    db,
    store: sessionStore(db),
    connectorState: new ConnectorStateStore(db),
    dataDir: tmpdir(),
    channels: [{ channelId: 'C1', repo: 'o/r' }],
    skills: {
      runnable: [
        {
          name: 'refine',
          path: '.agents/skills/refine/SKILL.md',
          frontmatter: { name: 'refine', description: 'refine', connectors: [], levels: [] },
        },
      ],
      errors: [],
    },
    limits: { minDiskBytes: 0, minMemoryBytes: 0 },
    logger: recordingLogger().logger,
    executor: new FakeSkillExecutor(),
    botName: 'tagbot',
  }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

it.each(['position', 'started', 'result'])(
  'r2-4 releases slots and preserves reply order while Slack holds the %s',
  async hold => {
    const deps = waiting()
    const slack = new RecordingPublisher()
    const ack = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const publisher: ConversationPublisher = {
      async publishInThread(reply) {
        const phase = reply.text.includes('position')
          ? 'position'
          : reply.text.includes('started')
            ? 'started'
            : 'result'
        if (phase === hold) await ack.promise
        await slack.publishInThread(reply)
      },
    }
    const admission = await startSkillAdmission({
      ...deps,
      publisher,
      executor: {
        async run(invocation) {
          await finish.promise
          return deps.executor.run(invocation)
        },
      },
    })
    const mentions = ['A', 'B', 'C', 'D', 'E'].map(threadTs =>
      handleSkillCommand(
        { ...deps, admission, publisher, inputs: { pendingCount: () => 0 } },
        { ...deps.channels[0], threadTs },
        `run refine: ${threadTs}`,
      ),
    )
    const replies = () => slack.replies.filter(r => r.threadTs === 'E').map(r => r.text)
    try {
      await tick()
      expect(await admission.queuedCount()).toBe(1)
      finish.resolve()
      await tick()
      expect(deps.executor.invocations.map(i => i.input)).toEqual(['A', 'B', 'C', 'D', 'E'])
      expect(await readActiveSkillRuns(deps.store)).toEqual({ available: true, value: 0 })
      expect(replies()).toHaveLength(['position', 'started', 'result'].indexOf(hold))
    } finally {
      finish.resolve()
      ack.resolve()
      await Promise.all(mentions)
      await tick()
      deps.db.close()
    }
    expect(replies()).toEqual([
      expect.stringContaining('position 1'),
      expect.stringContaining('started'),
      expect.stringContaining('with: E'),
    ])
  },
)

it.each([false, true])(
  'r2-1 holds a failed delivery slot until stopped (stop fails %s)',
  async failStop => {
    const deps = waiting('A', 'B', 'C', 'D', 'E')
    const stop = Promise.withResolvers<void>()
    class FailedDelivery extends FakeManagedAgentsSdk {
      override async sendEvent(id: string, input: string) {
        if (input === 'A') throw new Error('delivery failed')
        await super.sendEvent(id, input)
      }

      override async closeSession(id: string) {
        await stop.promise
        if (!canClose) throw new Error('stop failed')
        await super.closeSession(id)
      }
    }
    let canClose = !failStop
    const sdk = new FailedDelivery()
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit: 'abc', skills: [] }),
    })
    const publisher = new RecordingPublisher()
    if (failStop) vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const admission = await startSkillAdmission({
        ...deps,
        publisher,
        executor: new SandboxSkillExecutor(provider),
      })
      await tick()
      expect(sdk.opened).toHaveLength(4)
      expect(await admission.queuedRefs()).toEqual(['E'])
      expect(await readActiveSkillRuns(deps.store)).toEqual({ available: true, value: 4 })
      stop.resolve()
      await tick()
      if (failStop) {
        expect(sdk.opened).toHaveLength(4)
        canClose = true
        await vi.advanceTimersByTimeAsync(5000)
      }
      expect((await provider.result('fake-session-1')).status).toBe(failStop ? 'failed' : 'stopped')
      expect(sdk.opened).toHaveLength(5)
      expect(await admission.queuedRefs()).toEqual([])
      expect(publisher.replies.filter(r => r.threadTs === 'A').at(-1)?.text).toMatch(
        /error|wrong|fail|couldn/i,
      )
    } finally {
      vi.useRealTimers()
      stop.resolve()
      for (let i = 1; i <= sdk.opened.length; i++) sdk.completeSession(`fake-session-${i}`)
      await tick()
      deps.db.close()
    }
  },
)

it('r2-1 keeps E queued after failed input, stop and stream until close succeeds', async () => {
  const deps = waiting('A', 'B', 'C', 'D', 'E')
  const disconnect = Promise.withResolvers<void>()
  let canClose = false
  let closed = false
  class LostStream extends FakeManagedAgentsSdk {
    override async sendEvent(id: string, input: string) {
      if (input === 'A') throw new Error('delivery failed')
      await super.sendEvent(id, input)
    }

    override async *events(id: string) {
      if (id !== 'fake-session-1') return yield* super.events(id)
      await disconnect.promise
      throw new Error('connection lost')
    }

    override async closeSession(id: string) {
      if (!canClose) throw new Error('stop failed')
      await super.closeSession(id)
      closed = true
    }
  }
  const sdk = new LostStream()
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'abc', skills: [] }),
  })
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    const admission = await startSkillAdmission({
      ...deps,
      publisher: new RecordingPublisher(),
      executor: new SandboxSkillExecutor(provider),
    })
    await tick()
    disconnect.resolve()
    await tick()
    expect(sdk.opened).toHaveLength(4)
    expect(await admission.queuedRefs()).toEqual(['E'])
    expect(await readActiveSkillRuns(deps.store)).toEqual({ available: true, value: 4 })
    canClose = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(closed).toBe(true)
    expect(sdk.opened).toHaveLength(5)
    expect(await admission.queuedRefs()).toEqual([])
  } finally {
    vi.useRealTimers()
    for (let i = 1; i <= sdk.opened.length; i++) sdk.completeSession(`fake-session-${i}`)
    await tick()
    deps.db.close()
  }
})

it.each(['settle', 'crash', 'stop', 'forced stop', 'remove failed'])(
  'r3-4 keeps E queued until Docker removes A (%s)',
  async mode => {
    const deps = waiting('A', 'B', 'C', 'D', 'E')
    const dir = mkdtempSync(join(tmpdir(), 'teardown-'))
    const hold = Promise.withResolvers<void>()
    const first = 'fake-container-1'
    let attempts = 0
    class SlowDocker extends FakeDockerRuntime {
      override async remove(id: string) {
        if (id === first) {
          attempts++
          if (mode === 'remove failed' && attempts === 1) throw new Error('daemon unavailable')
          await hold.promise
        }
        await super.remove(id)
      }
    }
    const runtime = new SlowDocker()
    const provider = new DockerPiSandboxProvider({
      lifecycle: new DockerLifecycle(runtime),
      resolveMount: async () => ({ commit: 'abc', skills: [] }),
      prepareWorkspace: async () => mkdtempSync(join(dir, 'job-')),
      image: 'learnn/pi:1.4.0',
      ...fakeProviderProxies(),
      stopTimeoutMs: 10,
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const admission = await startSkillAdmission({
        ...deps,
        publisher: new RecordingPublisher(),
        executor: new SandboxSkillExecutor(provider),
      })
      await tick()
      const pi = runtime.pis.get(first)!
      if (mode === 'forced stop') pi.write = () => undefined
      const stop = mode.endsWith('stop') ? provider.stop(first) : undefined
      if (!stop && mode === 'crash') pi.crash()
      else if (!stop) pi.settle()
      await vi.advanceTimersByTimeAsync(100)
      await tick()
      expect(attempts).toBe(1)
      expect(runtime.running).toHaveLength(4)
      expect(await admission.queuedRefs()).toEqual(['E'])
      expect(await readActiveSkillRuns(deps.store)).toEqual({ available: true, value: 4 })
      let settled = false
      const result = provider.result(first).then(r => {
        settled = true
        return r.status
      })
      await tick()
      expect(settled).toBe(false)
      hold.resolve()
      await vi.advanceTimersByTimeAsync(5000)
      await stop
      expect(await result).toBe(stop ? 'stopped' : mode === 'crash' ? 'failed' : 'completed')
      await tick()
      expect(runtime.removed).toEqual([first])
      expect(runtime.created).toHaveLength(5)
      expect(runtime.running).toHaveLength(4)
      expect(await admission.queuedRefs()).toEqual([])
    } finally {
      hold.resolve()
      await vi.advanceTimersByTimeAsync(5000)
      vi.useRealTimers()
      await Promise.allSettled(runtime.running.map(id => provider.stop(id)))
      await tick()
      deps.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.each(['before open', 'after open', 'restart while busy'])(
  'r3-1 retries a busy writer without replaying an opened job (%s)',
  async when => {
    const dir = mkdtempSync(join(tmpdir(), 'busy-claim-'))
    const path = join(dir, 'queue.db')
    const deps = { ...waiting('A'), publisher: new RecordingPublisher() }
    deps.db.prepare('VACUUM INTO ?').run(path)
    deps.db.close()
    const db = openDb(path)
    db.pragma('busy_timeout = 0')
    const writer = openDb(path)
    class Locked extends InMemoryFakeSandboxProvider {
      override async startJob(request: Parameters<InMemoryFakeSandboxProvider['startJob']>[0]) {
        const job = await super.startJob(request)
        if (when !== 'before open') writer.exec('BEGIN IMMEDIATE')
        return job
      }

      override async sendInput(id: string, text: string) {
        await super.sendInput(id, text)
        await this.complete(id)
      }
    }
    const provider = new Locked()
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const real = over(db)
      let locked = false
      const store = {
        ...real.store,
        markOpening: (...args: Parameters<typeof real.store.markOpening>) => {
          if (when === 'before open' && !locked) {
            locked = true
            writer.exec('BEGIN IMMEDIATE')
          }
          return real.store.markOpening(...args)
        },
      }
      await startSkillAdmission({
        ...deps,
        ...real,
        store,
        executor: new SandboxSkillExecutor(provider),
      })
      await tick()
      await vi.advanceTimersByTimeAsync(500)
      expect(provider.startedChannels).toHaveLength(when === 'before open' ? 0 : 1)
      if (when === 'restart while busy') db.close()
      writer.exec('ROLLBACK')
      await vi.advanceTimersByTimeAsync(1000)
      await tick()
      if (db.open) {
        expect(provider.startedChannels).toEqual(['C1'])
        expect(deps.publisher.replies.at(-1)?.text).toContain('echo: A')
        expect(await readActiveSkillRuns(sessionStore(db))).toEqual({ available: true, value: 0 })
        expect(db.prepare('SELECT job_ref FROM starting_jobs').all()).toEqual([])
        db.close()
      }
      await startSkillAdmission({ ...deps, ...over(writer) })
      await tick()
      expect(deps.executor.invocations).toEqual([])
    } finally {
      vi.useRealTimers()
      if (db.open) db.close()
      writer.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it('r1-2 recovers a crash after drain in FIFO order, excluding opened sandboxes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'admission-'))
  const deps = { ...waiting('A', 'B', 'C', 'D', 'E'), publisher: new RecordingPublisher() }
  let before = ''
  class Snapping extends InMemoryFakeSandboxProvider {
    override async startJob(request: Parameters<InMemoryFakeSandboxProvider['startJob']>[0]) {
      return super.startJob(request)
    }
  }
  const provider = new Snapping()
  const snapshot = (name: string) => {
    const path = join(dir, name)
    deps.db.prepare('VACUUM INTO ?').run(path)
    return path
  }
  try {
    // Freeze the committed SQLite state before the first sandbox opens.
    const real = deps.store
    const store = {
      ...real,
      markOpening: (...args: Parameters<typeof real.markOpening>) => {
        before ||= snapshot('before.db')
        return real.markOpening(...args)
      },
    }
    await startSkillAdmission({ ...deps, store, executor: new SandboxSkillExecutor(provider) })
    await tick()
    expect(provider.startedChannels).toHaveLength(4)
    const after = snapshot('after.db')
    for (const [path, expected] of [
      [before, ['A', 'B', 'C', 'D', 'E']],
      [after, ['E']],
    ] as const) {
      const db = openDb(path)
      const executor = new FakeSkillExecutor()
      try {
        await startSkillAdmission({ ...deps, ...over(db), executor })
        await tick()
        expect(executor.invocations.map(i => i.input)).toEqual(expected)
      } finally {
        db.close()
      }
    }
  } finally {
    deps.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it('r1-3 hands off B then C even while Slack holds the first start notice', async () => {
  const deps = waiting('B', 'C')
  const slack = new RecordingPublisher()
  const ack = Promise.withResolvers<void>()
  const publisher: ConversationPublisher = {
    async publishInThread(reply) {
      if (reply.threadTs === 'B' && reply.text.includes('started')) await ack.promise
      await slack.publishInThread(reply)
    },
  }
  try {
    const admission = await startSkillAdmission({ ...deps, publisher })
    await tick()
    expect(deps.executor.invocations.map(i => i.input)).toEqual(['B', 'C'])
    expect(await admission.queuedCount()).toBe(0)
    expect(slack.replies.map(r => r.threadTs)).toEqual(['C', 'C'])
    // A restart while B is waiting on Slack must not replay either invocation.
    await startSkillAdmission({ ...deps, publisher })
    await tick()
    expect(deps.executor.invocations).toHaveLength(2)
  } finally {
    ack.resolve()
    await tick()
    deps.db.close()
  }
  const b = slack.replies.filter(r => r.threadTs === 'B')
  expect(b[0]?.text).toContain('started')
  expect(b[1]?.text).toContain('with: B')
})

it('r1-3 a failed notice neither drops the job nor frees a live slot early', async () => {
  const deps = waiting('B', 'C', 'D', 'E', 'F')
  const finish = Promise.withResolvers<void>()
  const replies: string[] = []
  const starts: string[] = []
  try {
    const admission = await startSkillAdmission({
      ...deps,
      executor: {
        async run(invocation) {
          starts.push(invocation.input)
          await finish.promise
          return deps.executor.run(invocation)
        },
      },
      publisher: {
        async publishInThread(reply) {
          if (reply.text.includes('started')) throw new Error('Slack unavailable')
          replies.push(reply.threadTs)
        },
      },
    })
    await tick()
    expect(starts).toEqual(['B', 'C', 'D', 'E'])
    expect(await admission.queuedRefs()).toEqual(['F'])
  } finally {
    finish.resolve()
    await tick()
    deps.db.close()
  }
  expect(replies.sort()).toEqual(['B', 'C', 'D', 'E', 'F'])
})

it.each(['capacity', 'eligibility'])(
  'r3-3 retries a failed queued %s notice without running the refused job',
  async reason => {
    const deps = waiting('A', 'B', 'C')
    const slack = new RecordingPublisher()
    let offline = true
    const publisher: ConversationPublisher = {
      async publishInThread(reply) {
        if (offline) throw new Error('Slack unavailable')
        await slack.publishInThread(reply)
      },
    }
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const admission = await startSkillAdmission({
        ...deps,
        publisher,
        ...(reason === 'capacity'
          ? { limits: { minDiskBytes: Number.MAX_SAFE_INTEGER, minMemoryBytes: 0 } }
          : { skills: { runnable: [], errors: [] } }),
      })
      await tick()
      expect(await admission.queuedCount()).toBe(0)
      expect(await readActiveSkillRuns(deps.store)).toEqual({ available: true, value: 0 })
      offline = false
      await vi.advanceTimersByTimeAsync(5000)
      expect(slack.replies.map(r => r.threadTs).sort()).toEqual(['A', 'B', 'C'])
      for (const reply of slack.replies) {
        expect(reply.text).toContain(reason === 'capacity' ? 'at capacity' : "isn't available")
      }
      await startSkillAdmission({ ...deps, publisher })
      await tick()
      expect(slack.replies).toHaveLength(3)
      expect(deps.executor.invocations).toEqual([])
    } finally {
      vi.useRealTimers()
      deps.db.close()
    }
  },
)

it.each(['capacity', 'eligibility'])(
  'r3-3 restores only pending %s notices when the refused jobs become eligible again',
  async reason => {
    const deps = waiting('A', 'B', 'C', 'D', 'E')
    const dir = mkdtempSync(join(tmpdir(), 'refusals-'))
    const path = join(dir, 'snapshot.db')
    const held = Promise.withResolvers<void>()
    const publisher = new RecordingPublisher()
    try {
      await startSkillAdmission({
        ...deps,
        publisher: { publishInThread: () => held.promise },
        ...(reason === 'capacity'
          ? { limits: { minDiskBytes: Number.MAX_SAFE_INTEGER, minMemoryBytes: 0 } }
          : { skills: { runnable: [], errors: [] } }),
      })
      // Crash immediately after low-disk drain, or during delivery of the eligibility notice.
      if (reason === 'eligibility') await tick()
      deps.db.prepare('VACUUM INTO ?').run(path)
      const db = openDb(path)
      try {
        await startSkillAdmission({ ...deps, db, publisher })
        await tick()
        expect(deps.executor.invocations).toEqual([])
        expect(publisher.replies.map(r => r.threadTs).sort()).toEqual(['A', 'B', 'C', 'D', 'E'])
        for (const reply of publisher.replies) {
          expect(reply.text).toContain(reason === 'capacity' ? 'at capacity' : "isn't available")
        }
      } finally {
        db.close()
      }
    } finally {
      held.resolve()
      await tick()
      deps.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.each(['freeDiskBytes', 'freeMemoryBytes'] as const)(
  'r1-5 refuses a waiting job if %s falls below threshold before a slot opens',
  async resource => {
    const deps = waiting('A', 'B', 'C', 'D', 'E', 'F')
    const publisher = new RecordingPublisher()
    const finish = Promise.withResolvers<void>()
    const free = { freeDiskBytes: 100, freeMemoryBytes: 100 }
    const starts: string[] = []
    const admission = await startSkillAdmission(
      {
        ...deps,
        publisher,
        limits: { minDiskBytes: 100, minMemoryBytes: 100 },
        executor: {
          async run(invocation) {
            starts.push(invocation.input)
            await finish.promise
            return deps.executor.run(invocation)
          },
        },
      },
      () => {
        const sample = { ...free }
        free[resource] = 100
        return sample
      },
    )
    expect(await admission.queuedRefs()).toEqual(['E', 'F'])
    free[resource] = 99
    finish.resolve()
    await tick()
    expect(starts).toEqual(['A', 'B', 'C', 'D', 'F'])
    expect(publisher.replies.filter(r => r.threadTs === 'E')).toEqual([
      { channelId: 'C1', threadTs: 'E', text: expect.stringContaining('at capacity') },
    ])
    expect(await admission.queuedCount()).toBe(0)
    deps.db.close()
  },
)

it('r1-5 refuses an over-limit head on startup without reporting a start', async () => {
  const deps = waiting('old')
  const publisher = new RecordingPublisher()
  const admission = await startSkillAdmission({
    ...deps,
    publisher,
    limits: { minDiskBytes: Number.MAX_SAFE_INTEGER, minMemoryBytes: Number.MAX_SAFE_INTEGER },
  })
  await tick()
  expect(deps.executor.invocations).toEqual([])
  expect(publisher.replies).toEqual([
    { channelId: 'C1', threadTs: 'old', text: expect.stringContaining('at capacity') },
  ])
  expect(await admission.queuedCount()).toBe(0)
  deps.db.close()
})
