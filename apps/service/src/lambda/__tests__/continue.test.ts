import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import {
  createLogger,
  plainText,
  type RunCheckpoint,
  type RunCheckpointRepository,
} from '@learnn/shared'
import {
  ManagedAgentsSandboxProvider,
  type ResumeOutcome,
  type ResumeRequest,
} from '@learnn/execution'
import { FakeManagedAgentsSdk, InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { InMemoryObjectStore } from '@learnn/integrity'
import type { ThreadKey, ThreadSandbox } from '@learnn/shared'
import { jobKey, runConversation, stopIdleSandbox, type ThreadSandboxes } from '@learnn/session'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { RunControl } from '../continuation.js'
import { conversationGroup, type QueueEnvelope } from '../queue.js'
import { continueRun, RUN_CAP_TEXT, RUN_FAILED_TEXT, stopCheckpointed } from '../continue.js'

class MemoryCheckpoints implements RunCheckpointRepository {
  readonly items = new Map<string, RunCheckpoint>()
  async get(conversation: string, runId: string) {
    return this.items.get(`${conversation}#${runId}`)
  }
  async put(c: RunCheckpoint) {
    this.items.set(`${c.conversation}#${c.runId}`, c)
  }
  async delete(conversation: string, runId: string) {
    this.items.delete(`${conversation}#${runId}`)
  }
  async forConversation(conversation: string) {
    return [...this.items.values()].filter(c => c.conversation === conversation)
  }
}

const message = makeChannelMessage({ eventId: 'Ev1', threadTs: '1.1' })
const group = conversationGroup(message)
const q = (n: number) => ({ kind: 'continue' as const, message, runId: 'run-s', n })
const checkpoint = (over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  conversation: group,
  runId: 'run-s',
  sessionId: 's',
  cursor: 'e1',
  startedAt: 0,
  continuation: 1,
  answeredToolIds: [],
  posted: false,
  ...over,
})

function setup(outcome: ResumeOutcome, now = 1000, cp: RunCheckpoint | null = checkpoint()) {
  const checkpoints = new MemoryCheckpoints()
  if (cp) checkpoints.items.set(`${group}#${cp.runId}`, cp)
  const publisher = new FakeConversationPublisher()
  const updates: string[] = []
  const sent: QueueEnvelope[] = []
  const interrupted: string[] = []
  const requests: ResumeRequest[] = []
  const control = new RunControl({ checkpoints, now: () => now })
  const deps = {
    control,
    queue: { send: async (e: QueueEnvelope) => void sent.push(e) },
    resume: {
      resume: async (_: string, r: ResumeRequest) => {
        requests.push(r)
        await r.onOutput?.('hi')
        return outcome
      },
      interrupt: async (_: string, id: string) => void interrupted.push(id),
      proposeMemory: () => undefined,
    },
    chat: {
      publisher,
      progress: {
        open: async () => 'p1',
        update: async (_: unknown, __: string, text: string) => void updates.push(text),
      },
    },
    maxRunMs: 10_000,
    now: () => now,
    marginMs: 0,
  }
  return { deps, checkpoints, publisher, updates, sent, interrupted, requests }
}

const done: ResumeOutcome = { status: 'completed', output: 'answer', answeredToolIds: [] }

function rejectNotice(report: ReturnType<typeof vi.fn>, fault: string) {
  const unsent = () => Object.assign(new Error('notice unsent'), { posted: false })
  if (fault.startsWith('unsent')) report.mockRejectedValueOnce(unsent())
  if (fault === 'unsent twice') report.mockRejectedValueOnce(unsent())
  if (fault.startsWith('unknown')) report.mockRejectedValueOnce(new Error('no response'))
}

function recordProgress(updates: string[], fault: string) {
  let rejectWarning = fault.endsWith('warning rejected')
  const record = async (text: string) => {
    updates.push(text)
    if (rejectWarning && text.includes('saving or notifying its patch could not be confirmed')) {
      rejectWarning = false
      throw new Error('progress warning unavailable')
    }
  }
  return {
    open: async (_: unknown, text: string) => {
      await record(text)
      return 'p1'
    },
    update: async (_: unknown, __: string, text: string) => record(text),
  }
}

it.each([
  { mode: 'stream', fault: 'none' },
  { mode: 'history', fault: 'none' },
  { mode: 'continuation', fault: 'none' },
  { mode: 'stream', fault: 'unsent once' },
  { mode: 'history', fault: 'unsent once' },
  { mode: 'stream', fault: 'unsent twice' },
  { mode: 'history', fault: 'unsent twice' },
  { mode: 'stream', fault: 'unknown' },
  { mode: 'history', fault: 'unknown' },
  { mode: 'stream', fault: 'unknown and warning rejected' },
  { mode: 'history', fault: 'unknown and warning rejected' },
])(
  'saves changed files when a conversation without an environment ends ($mode; notice fault=$fault)',
  async ({ mode, fault }) => {
    const { ports, close } = openSqliteStorage()
    onTestFinished(close)
    const { patches, runCheckpoints: checkpoints, threadSandboxes: store } = ports.execution
    const control = new RunControl({ checkpoints, now: () => 1000 })
    const { teamId, channelId, userId } = message
    const thread = { teamId, channelId, threadTs: '1.1' }
    const repo = 'org/app'
    const commit = 'a'.repeat(40)
    const objects = new InMemoryObjectStore()
    const report = vi.fn()
    rejectNotice(report, fault)
    const sdk = new FakeManagedAgentsSdk()
    const capture = vi.spyOn(sdk, 'capturePatch').mockResolvedValueOnce('changed files')
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit, skills: [] }),
      patches: {
        store: objects,
        patches,
        integrity: ports.integrity,
        retentionDays: 7,
        maxBytes: 512,
        report,
      },
      ...(mode !== 'stream' && { continuation: control }),
    })
    const results = vi.spyOn(provider, 'result')
    const start = provider.startJob.bind(provider)
    provider.startJob = async request => {
      const job = await start(request)
      if (mode !== 'continuation' || sdk.opened.length > 1) sdk.completeTurn(job.jobId)
      return job
    }
    const sandboxes: ThreadSandboxes = {
      store,
      capture: (thread, box) =>
        provider.captureChanges(box.sandboxId, {
          thread,
          repo: box.repo ?? repo,
          commit: box.commit,
        }),
    }
    const { deps, updates } = setup(done)
    const logger = createLogger('silent')
    const sandbox = { provider, logger, progress: recordProgress(updates, fault) }
    const ask = (prompt: string) =>
      runConversation({ sandbox, sandboxes, logger }, { thread, repo, prompt, userId })
    control.begin({ message, deadlineAt: 0 })
    await ask('edit a file')
    if (mode === 'continuation') {
      expect(capture).not.toHaveBeenCalled()
      const { sessionId, runId } = control.yielded!
      sdk.completeTurn(sessionId)
      const resume = {
        ...deps.resume,
        resume: (_: string, r: ResumeRequest) => provider.resumeJob(r),
      }
      await continueRun({ ...deps, resume, control, sandboxes }, { ...q(1), runId }, 5000)
    }
    expect(await store.get(jobKey(thread))).toMatchObject({ state: 'stopped', commit })
    expect(report).toHaveBeenCalledTimes(fault.startsWith('unsent') ? 2 : 1)
    expect(report).toHaveBeenLastCalledWith(thread, expect.objectContaining({ status: 'saved' }))
    expect([...objects.objects.values()]).toEqual(['changed files'])
    expect(await patches.get(teamId, channelId, report.mock.calls[0]![1].name)).toMatchObject({
      repo,
      baseCommit: commit,
    })
    if (fault.startsWith('unknown') || fault === 'unsent twice') {
      expect(await results.mock.results.at(-1)?.value).toMatchObject({
        status: 'failed',
        patchCapturePending: true,
      })
      expect(updates.join(' ')).toContain('saving or notifying its patch could not be confirmed')
      expect(await store.get(jobKey(thread))).toMatchObject({
        agent: 'managed-agents',
        state: 'stopped',
        capturePendingUntil: expect.any(Number),
      })
      await ask('start over before capture is resolved')
      expect(sdk.opened).toHaveLength(1)
      expect(await store.get(jobKey(thread))).toMatchObject({
        capturePendingUntil: expect.any(Number),
      })
      const stop = () => stopIdleSandbox({ sandboxes, stop: vi.fn() }, thread)
      if (fault.startsWith('unknown')) {
        await expect(stop()).rejects.toThrow('Patch notice delivery unconfirmed')
        expect(await store.get(jobKey(thread))).toMatchObject({
          capturePendingUntil: expect.any(Number),
        })
        expect(report).toHaveBeenCalledOnce()
      } else {
        expect(await stop()).toBe(true)
        expect((await store.get(jobKey(thread)))?.capturePendingUntil).toBeUndefined()
        expect(report).toHaveBeenCalledTimes(3)
      }
      expect(capture).toHaveBeenCalledOnce()
      expect(objects.objects.size).toBe(1)
    } else {
      await ask('start over')
      expect(sdk.opened).toHaveLength(2)
      expect(report).toHaveBeenCalledTimes(fault === 'unsent once' ? 2 : 1)
    }
  },
)

describe('continueRun', () => {
  it.each([
    'final reply',
    'checkpoint',
    'patch notice',
    'run cap',
    'ledger after storage',
    'ledger after delivery',
  ])('saves one patch across workers after a failed %s', async fault => {
    const { ports, close } = openSqliteStorage()
    onTestFinished(close)
    const { patches, runCheckpoints: checkpoints, threadSandboxes: store } = ports.execution
    const oneShot = { repo: 'org/skill', commit: 'a'.repeat(40) }
    await checkpoints.put(checkpoint({ oneShot }))
    const capped = fault === 'run cap'
    const t = setup(done, capped ? 20_000 : 1000)
    const objects = new InMemoryObjectStore()
    const capturePatch = vi.fn(async () => 'changed files')
    const report = vi.fn(async () => {})
    const create = vi.spyOn(patches, 'create')
    if (fault === 'checkpoint') vi.spyOn(checkpoints, 'put').mockRejectedValueOnce(new Error(fault))
    else if (fault === 'patch notice')
      report.mockRejectedValueOnce(Object.assign(new Error(fault), { posted: false }))
    else if (fault.startsWith('ledger')) {
      const set = ports.integrity.setOperationStatus.bind(ports.integrity)
      let failed = false
      vi.spyOn(ports.integrity, 'setOperationStatus').mockImplementation(
        async (id, status, detail) => {
          const op = await ports.integrity.getOperation(id)
          if (
            !failed &&
            op?.type === 'capture_patch' &&
            status === (fault === 'ledger after storage' ? 'started' : 'verified')
          ) {
            failed = true
            throw new Error(fault)
          }
          await set(id, status, detail)
        },
      )
    } else vi.spyOn(t.publisher, 'publishInThread').mockRejectedValueOnce(new Error(fault))
    const deliver = () => {
      const provider = new ManagedAgentsSandboxProvider({
        sdk: Object.assign(new FakeManagedAgentsSdk(), { capturePatch }),
        resolveMount: async () => ({ commit: oneShot.commit, skills: [] }),
        patches: {
          store: objects,
          patches,
          integrity: ports.integrity,
          retentionDays: 7,
          maxBytes: 512,
          report,
        },
      })
      const sandboxes = {
        store,
        capture: (thread: ThreadKey) => provider.captureChanges('s', { thread, ...oneShot }),
      }
      const control = new RunControl({ checkpoints })
      return continueRun({ ...t.deps, control, sandboxes }, q(1), 5000)
    }
    await expect(deliver()).rejects.toThrow(fault)
    await deliver()
    expect(objects.objects.size).toBe(1)
    expect(create).toHaveBeenCalledOnce()
    expect(capturePatch).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledTimes(fault === 'patch notice' ? 2 : 1)
    expect(report).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'saved',
        name: create.mock.calls[0]![0].name,
      }),
    )
    expect(t.publisher.replies.at(-1)?.text).toContain(capped ? RUN_CAP_TEXT : 'answer')
    expect(await checkpoints.get(group, 'run-s')).toBeUndefined()
  })

  it.each(['unchanged', 'failed'] as const)(
    'settles a known %s capture after transient ledger failure',
    async outcome => {
      const { ports, close } = openSqliteStorage()
      onTestFinished(close)
      const { patches } = ports.execution
      const objects = new InMemoryObjectStore()
      const capturePatch = vi.fn(async () => {
        if (outcome === 'failed') throw new Error('capture denied')
        return null
      })
      const report = vi.fn()
      const set = ports.integrity.setOperationStatus.bind(ports.integrity)
      let failed = false
      vi.spyOn(ports.integrity, 'setOperationStatus').mockImplementation(
        async (id, status, detail) => {
          if (!failed && (await ports.integrity.getOperation(id))?.type === 'capture_patch') {
            failed = true
            throw new Error('ledger unavailable')
          }
          await set(id, status, detail)
        },
      )
      const provider = new ManagedAgentsSandboxProvider({
        sdk: Object.assign(new FakeManagedAgentsSdk(), { capturePatch }),
        resolveMount: async () => ({ commit: 'a'.repeat(40), skills: [] }),
        patches: {
          store: objects,
          patches,
          integrity: ports.integrity,
          retentionDays: 7,
          maxBytes: 512,
          report,
        },
      })
      const workspace = {
        thread: { teamId: message.teamId, channelId: message.channelId, threadTs: '1.1' },
        repo: 'org/skill',
        commit: 'a'.repeat(40),
      }
      await provider.captureChanges('s', workspace)
      await provider.captureChanges('s', workspace)
      expect(capturePatch).toHaveBeenCalledOnce()
      expect(report).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0)
      expect(objects.objects.size).toBe(0)
      const { recorded } = await ports.integrity.runOperations('s')
      expect(recorded).toContainEqual(
        expect.objectContaining({
          type: 'capture_patch',
          status: outcome === 'failed' ? 'failed' : 'verified',
        }),
      )
    },
  )

  it('does not replay an ambiguous notice, retaining its named archive and the unfinished checkpoint', async () => {
    const { ports, close } = openSqliteStorage()
    onTestFinished(close)
    const { patches, runCheckpoints: checkpoints, threadSandboxes: store } = ports.execution
    const oneShot = { repo: 'org/skill', commit: 'a'.repeat(40) }
    await checkpoints.put(checkpoint({ oneShot }))
    const objects = new InMemoryObjectStore()
    const report = vi.fn(async () => {
      throw new Error('delivery response lost')
    })
    const capturePatch = vi.fn(async () => 'changed files')
    const provider = new ManagedAgentsSandboxProvider({
      sdk: Object.assign(new FakeManagedAgentsSdk(), { capturePatch }),
      resolveMount: async () => ({ commit: oneShot.commit, skills: [] }),
      patches: {
        store: objects,
        patches,
        integrity: ports.integrity,
        retentionDays: 7,
        maxBytes: 512,
        report,
      },
    })
    const { deps } = setup(done)
    const sandboxes = {
      store,
      capture: (thread: ThreadKey) => provider.captureChanges('s', { thread, ...oneShot }),
    }
    const control = new RunControl({ checkpoints })
    const deliver = () => continueRun({ ...deps, control, sandboxes }, q(1), 5000)
    await expect(deliver()).rejects.toThrow('delivery response lost')
    await expect(deliver()).rejects.toThrow('Patch notice delivery unconfirmed')
    expect(report).toHaveBeenCalledOnce()
    expect(capturePatch).toHaveBeenCalledOnce()
    expect(objects.objects.size).toBe(1)
    expect(await checkpoints.get(group, 'run-s')).toBeDefined()
  })

  it('captures a one-shot skill on completion after multiple handovers', async () => {
    const t = setup({ ...done, status: 'yielded' }, 1000, null)
    const oneShot = { repo: 'org/skill', commit: 'a'.repeat(40) }
    const capture = vi.fn()
    const store = openSqliteStorage().ports.execution.threadSandboxes
    const deps = { ...t.deps, sandboxes: { store, capture } }
    deps.control.begin({ message, deadlineAt: 0 })
    await deps.control.save({ sessionId: 's', oneShot, answeredToolIds: [], yielded: true })
    await continueRun(deps, q(1), 5000)
    expect(capture).not.toHaveBeenCalled()
    deps.resume.resume = async () => done
    await continueRun(deps, q(2), 5000)
    await continueRun(deps, q(2), 5000)
    expect(capture).toHaveBeenCalledExactlyOnceWith(
      { teamId: message.teamId, channelId: message.channelId, threadTs: '1.1' },
      { sandboxId: 's', ...oneShot },
    )
  })

  it('keeps calling Connectors for the thread and the member who asked', async () => {
    const t = setup(done)
    await continueRun(t.deps, q(1), 5000)
    const { teamId, channelId, userId } = message
    expect(t.requests[0]?.requester).toEqual({ teamId, channelId, threadTs: '1.1', userId })
  })

  it('replies once with the result in the progress message and clears the checkpoint (AC2)', async () => {
    const t = setup(done, 1000, checkpoint({ progressTs: 'p1' }))
    await continueRun(t.deps, q(1), 5000)
    expect(t.updates.at(-1)).toContain('answer')
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('relays output on the progress message while resuming (F3)', async () => {
    const t = setup(done, 1000, checkpoint({ progressTs: 'p1' }))
    await continueRun(t.deps, q(1), 5000)
    expect(t.updates[0]).toBe('hi')
  })

  it("keeps earlier invocations' text when a later one streams (F5)", async () => {
    const t = setup(done, 1000, checkpoint({ progressTs: 'p1', progressText: 'earlier ' }))
    await continueRun(t.deps, q(1), 5000)
    expect(t.updates[0]).toBe('earlier hi')
  })

  it('saves the streamed text on yield so the next invocation continues it (F5)', async () => {
    const t = setup(
      { status: 'yielded', output: '', cursor: 'e2', answeredToolIds: [] },
      1000,
      checkpoint({ progressTs: 'p1', progressText: 'earlier ' }),
    )
    await continueRun(t.deps, q(1), 5000)
    expect(t.checkpoints.items.get(`${group}#run-s`)).toMatchObject({ progressText: 'earlier hi' })
  })

  it('keeps streamed text in a mid-run checkpoint so a retry does not wipe it (F6)', async () => {
    const t = setup(done, 1000, checkpoint({ progressTs: 'p1', progressText: 'earlier ' }))
    t.deps.resume.resume = async (_, r) => {
      await r.onOutput?.('hi')
      await r.onCheckpoint?.({ cursor: 'e2', answeredToolIds: ['t1'] })
      throw new Error('boom')
    }
    await continueRun(t.deps, q(1), 5000).catch(() => {})
    expect(t.checkpoints.items.get(`${group}#run-s`)).toMatchObject({ progressText: 'earlier hi' })
  })

  it('stops editing the progress message once it is gone (F5)', async () => {
    const t = setup(done, 1000, checkpoint({ progressTs: 'p1' }))
    let calls = 0
    t.deps.resume.resume = async (_, r) => {
      await r.onOutput?.('a')
      await r.onOutput?.('b')
      return done
    }
    t.deps.chat.progress.update = async () => (++calls, false) as never
    await continueRun(t.deps, q(1), 5000)
    expect(calls).toBe(2) // 'a' fails; 'b' skipped; final reply tries update once, then posts
    expect(t.publisher.replies.map(r => r.text)).toEqual([expect.stringContaining('answer')])
  })

  it('yields again: saves a checkpoint and enqueues one continuation', async () => {
    const t = setup({ status: 'yielded', output: '', cursor: 'e2', answeredToolIds: [] })
    await continueRun(t.deps, q(1), 5000)
    expect(t.sent).toEqual([
      {
        message: { kind: 'continue', message, runId: 'run-s', n: 2 },
        groupId: group,
        deduplicationId: 'continue:run-s:2',
      },
    ])
    expect(t.checkpoints.items.get(`${group}#run-s`)).toMatchObject({
      continuation: 2,
      cursor: 'e2',
    })
  })

  it('stops a run over its cap: interrupts, says so, deletes the checkpoint (AC6)', async () => {
    const t = setup(done, 20_000)
    await continueRun(t.deps, q(1), 5000)
    expect(t.interrupted).toEqual(['s'])
    expect(t.publisher.replies.map(r => r.text)).toEqual([RUN_CAP_TEXT])
    expect(t.checkpoints.items.size).toBe(0)
    expect(t.requests).toEqual([])
  })

  it('reports a failed run', async () => {
    const t = setup({ status: 'failed', output: '', answeredToolIds: [] })
    await continueRun(t.deps, q(1), 5000)
    expect(t.publisher.replies.map(r => r.text)).toEqual([RUN_FAILED_TEXT])
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('is a no-op on a stale redelivery or a missing checkpoint', async () => {
    const stale = setup(done)
    await continueRun(stale.deps, q(0), 5000)
    expect(stale.requests).toEqual([])
    expect(stale.checkpoints.items.size).toBe(1)
    const gone = setup(done, 1000, null)
    await continueRun(gone.deps, q(1), 5000)
    expect(gone.requests).toEqual([])
  })

  it('does not post again when the result was already posted', async () => {
    const t = setup(done, 1000, checkpoint({ posted: true }))
    await continueRun(t.deps, q(1), 5000)
    expect(t.requests).toEqual([])
    expect(t.publisher.replies).toEqual([])
    expect(t.updates).toEqual([])
    expect(t.checkpoints.items.size).toBe(0)
  })
})

describe('stopCheckpointed', () => {
  it('does not interrupt ended turns of the same session on stop', async () => {
    const t = setup(done, 1000, checkpoint({ continuation: 0 }))
    await t.checkpoints.put(checkpoint({ runId: 'run-s-2', posted: true }))
    await stopCheckpointed(t.deps, message)
    expect(t.interrupted).toEqual([])
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('interrupts the session and deletes the checkpoint', async () => {
    const t = setup(done)
    await stopCheckpointed(t.deps, message)
    expect(t.interrupted).toEqual(['s'])
    expect(t.checkpoints.items.size).toBe(0)
  })
})

describe('a run that continued an earlier session (#165)', () => {
  const later = () => checkpoint({ runId: 'run-s-2', from: 'e0' })
  const next = { ...q(1), runId: 'run-s-2' }

  it('is checkpointed under its own id, so its hand-overs are not duplicates', async () => {
    const t = setup(done)
    t.deps.control.begin({ message, deadlineAt: 0 })
    const state = { sessionId: 's', jobId: 's-2', from: 'e0', cursor: 'e1', answeredToolIds: [] }
    await t.deps.control.save({ ...state, yielded: true })
    expect(await t.checkpoints.get(group, 'run-s-2')).toMatchObject({
      ...{ sessionId: 's', from: 'e0', continuation: 1 },
    })
  })

  it('keeps its id and where it began across invocations', async () => {
    const yielded: ResumeOutcome = {
      ...{ status: 'yielded', output: '', cursor: 'e2', answeredToolIds: [] },
    }
    const t = setup(yielded, 1000, later())
    await continueRun(t.deps, next, 5000)
    expect(t.requests[0]).toMatchObject({
      runId: 'run-s-2',
      sessionId: 's',
      from: 'e0',
      cursor: 'e1',
    })
    expect([...t.checkpoints.items.values()]).toMatchObject([
      { runId: 'run-s-2', from: 'e0', cursor: 'e2', continuation: 2 },
    ])
    expect(t.sent[0]?.deduplicationId).toBe('continue:run-s-2:2')
  })
})

describe('the thread sandbox of a continued run (#165)', () => {
  const thread = jobKey({ ...message, threadTs: '1.1' })
  const running: ThreadSandbox = {
    ...{ conversation: thread, agent: 'managed-agents', sandboxId: 's', state: 'active' },
    ...{ startedAt: 1, cursor: 'e0', results: [] },
    snapshot: {
      ...{ environmentId: 'e', agent: 'managed-agents', provider: 'anthropic', model: 'm' },
      ...{ setupScript: '', variables: [] },
    },
  }
  async function kept(outcome: ResumeOutcome, now = 1000, sandbox = running) {
    const store = openSqliteStorage().ports.execution.threadSandboxes
    await store.put(sandbox)
    const t = setup(outcome, now)
    const deps = { ...t.deps, sandboxes: { store, now: () => now } }
    return { ...t, deps, sandbox: () => store.get(thread) }
  }

  it('waits for the next request once the run completes, from its last event', async () => {
    const t = await kept({ ...done, cursor: 'e9' })
    const capture = vi.fn()
    await continueRun({ ...t.deps, sandboxes: { ...t.deps.sandboxes, capture } }, q(1), 5000)
    expect(capture).not.toHaveBeenCalled()
    expect(await t.sandbox()).toEqual({
      ...{ ...running, state: 'idle', cursor: 'e9', lastRunEndedAt: 1000 },
      results: [{ at: 1000, text: 'answer' }],
    })
  })

  it.each(['completed', 'failed'] as const)(
    'preserves a zero-idle restore once across a worker handoff only when %s',
    async status => {
      const { ports, close } = openSqliteStorage()
      onTestFinished(close)
      const store = ports.execution.threadSandboxes
      const patch = { name: 'app-20261225-abcdef123456', baseCommit: 'a'.repeat(40) }
      const key = { ...message, threadTs: '1.1' }
      const repo = 'org/app'
      const logger = createLogger('silent')
      const provider = new InMemoryFakeSandboxProvider()
      const start = provider.startJob.bind(provider)
      const requested: (typeof patch | undefined)[] = []
      provider.startJob = async request => {
        requested.push(request.patch)
        const job = await start(request)
        await provider.complete(job.jobId)
        return {
          ...job,
          restored: {
            state: 'new-sandbox',
            commit: request.patch?.baseCommit ?? 'b'.repeat(40),
          },
        }
      }
      const result = provider.result.bind(provider)
      let handedOff = true
      provider.result = async id => ({
        ...(await result(id)),
        ...(handedOff && { yielded: true as const }),
      })
      const { deps } = setup({ ...done, status })
      const sandboxes = { store, now: () => 1000 }
      const ask = (restore?: typeof patch) =>
        runConversation(
          { sandbox: { provider, logger, progress: deps.chat.progress }, sandboxes, logger },
          {
            thread: key,
            userId: message.userId,
            repo,
            prompt: 'work',
            ...(restore && { patch: restore }),
          },
        )
      await ask(patch)
      const active = await store.get(thread)
      expect(active?.state).toBe('active')
      await deps.control.checkpoints.put(checkpoint({ sessionId: active!.sandboxId }))
      await continueRun({ ...deps, sandboxes }, q(1), 5000)
      handedOff = false
      await ask()
      await ask()
      expect(requested).toEqual([patch, status === 'completed' ? patch : undefined, undefined])
    },
  )

  it('captures an older checkpoint without a snapshot or one-shot metadata', async () => {
    const sandbox: ThreadSandbox = {
      conversation: thread,
      sandboxId: 's',
      state: 'active',
      startedAt: 1,
      results: [],
      commit: 'a'.repeat(40),
    }
    const t = await kept(done, 1000, sandbox)
    const capture = vi.fn()
    await continueRun({ ...t.deps, sandboxes: { ...t.deps.sandboxes, capture } }, q(1), 5000)
    expect(capture).toHaveBeenCalledExactlyOnceWith(
      { teamId: message.teamId, channelId: message.channelId, threadTs: '1.1' },
      sandbox,
    )
    expect((await t.sandbox())?.state).toBe('stopped')
  })

  it('repairs a failed sandbox save on redelivery without repeating the answer or result', async () => {
    const t = await kept({ ...done, cursor: 'e9' })
    const { store } = t.deps.sandboxes
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('save failed'))
    await expect(continueRun(t.deps, q(1), 5000)).rejects.toThrow('save failed')
    vi.spyOn(t.checkpoints, 'delete').mockRejectedValueOnce(new Error('delete failed'))
    await expect(continueRun(t.deps, q(1), 5000)).rejects.toThrow('delete failed')
    await continueRun(t.deps, q(1), 5000)
    expect(await t.sandbox()).toMatchObject({
      state: 'idle',
      cursor: 'e9',
      results: [{ at: 1000, text: 'answer' }],
    })
    expect(t.publisher.replies).toHaveLength(1)
    expect(t.requests).toHaveLength(1)
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('keeps the restore line in the progress message, up to the result', async () => {
    const t = await kept(done, 1000, { ...running, notice: 'Session resumed.' })
    t.checkpoints.items.set(`${group}#run-s`, checkpoint({ progressTs: 'p1' }))
    await continueRun(t.deps, q(1), 5000)
    expect(t.updates).toHaveLength(2)
    expect(t.updates[0]).toBe('Session resumed.\n\nhi')
    expect(t.updates[1]).toMatch(/^Session resumed\.\n\n[^]*answer/)
    expect(await t.sandbox()).not.toHaveProperty('notice')
  })

  it('stays active while the run is handed over again', async () => {
    const t = await kept({ ...done, status: 'yielded', cursor: 'e2' })
    await continueRun(t.deps, q(1), 5000)
    expect(await t.sandbox()).toEqual(running)
  })

  it.each<[string, ResumeOutcome, number]>([
    ['fails', { ...done, status: 'failed' }, 1000],
    ['is stopped', { ...done, status: 'stopped' }, 1000],
    ['exceeds its cap', done, 20_000],
  ])('has ended when the run %s', async (_, outcome, now) => {
    const t = await kept(outcome, now)
    await continueRun(t.deps, q(1), 5000)
    expect((await t.sandbox())?.state).toBe('stopped')
  })

  it('interrupts a live first invocation after a crash before handoff, only once', async () => {
    const t = await kept(done)
    await t.checkpoints.put(checkpoint({ continuation: 0, answeredToolIds: ['t1'], from: 'e0' }))
    await t.checkpoints.put(checkpoint({ continuation: 0, runId: 'run-old', cursor: 'e0' }))
    await stopCheckpointed(t.deps, message)
    expect(t.interrupted).toEqual(['s'])
    expect((await t.sandbox())?.state).toBe('stopped')
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('leaves a completed first invocation idle for the thread stop handler', async () => {
    const t = await kept(done, 1000, { ...running, state: 'idle' })
    await t.checkpoints.put(checkpoint({ continuation: 0, answeredToolIds: ['t1'] }))
    await stopCheckpointed(t.deps, message)
    expect(t.interrupted).toEqual([])
    expect((await t.sandbox())?.state).toBe('idle')
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('has ended after a stop between invocations', async () => {
    const t = await kept(done)
    await stopCheckpointed(t.deps, message)
    expect((await t.sandbox())?.state).toBe('stopped')
  })

  it('retries the cap reply without interrupting or capturing the stopped session again', async () => {
    const t = await kept(done, 20_000)
    const capture = vi.fn()
    const deps = { ...t.deps, sandboxes: { ...t.deps.sandboxes, capture } }
    vi.spyOn(t.publisher, 'publishInThread').mockRejectedValueOnce(new Error('offline'))
    await expect(continueRun(deps, q(1), 5000)).rejects.toThrow('offline')
    await continueRun(deps, q(1), 5000)
    expect(capture).toHaveBeenCalledOnce()
    expect(t.interrupted).toEqual(['s'])
    expect(t.publisher.replies.map(r => r.text)).toEqual([RUN_CAP_TEXT])
    expect((await t.sandbox())?.state).toBe('stopped')
  })

  it.each(['stop', 'run cap'])(
    'warns and preserves a failed interrupt for retry on %s',
    async reason => {
      const t = await kept(done, 20_000)
      const capture = vi.fn()
      const deps = { ...t.deps, sandboxes: { ...t.deps.sandboxes, capture } }
      const stop = () =>
        reason === 'stop' ? stopCheckpointed(deps, message) : continueRun(deps, q(1), 5000)
      vi.spyOn(deps.resume, 'interrupt').mockRejectedValueOnce(new Error('private provider error'))
      await expect(stop()).rejects.toThrow()
      expect(t.publisher.replies.map(r => r.text)).toEqual([expect.stringMatching(/not saved/i)])
      expect(t.publisher.replies[0]?.text).not.toMatch(/was stopped|private provider error/)
      expect(await t.sandbox()).toEqual(running)
      expect(await t.checkpoints.get(group, 'run-s')).toEqual(checkpoint())
      expect(capture).not.toHaveBeenCalled()
      await stop()
      expect(capture).toHaveBeenCalledOnce()
      expect((await t.sandbox())?.state).toBe('stopped')
      expect(t.checkpoints.items.size).toBe(0)
    },
  )

  it('is left alone when the thread has another one', async () => {
    const other = { ...running, sandboxId: 'other' }
    const t = await kept(done, 1000, other)
    await continueRun(t.deps, q(1), 5000)
    expect(await t.sandbox()).toEqual(other)
  })
})

it.each<[string, Partial<RunCheckpoint> | null, boolean]>([
  ['handed over and not ended', {}, true],
  ['only saved in its first invocation', { continuation: 0 }, false],
  ['posted already', { posted: true }, false],
  ['past its maximum duration', { startedAt: -10_001 }, false],
  ['none', null, false],
])('a thread is busy with a run %s: %#', async (_, cp, busy) => {
  const { deps } = setup(done, 0, cp && checkpoint(cp))
  const { teamId, channelId } = message
  const thread = { teamId, channelId, threadTs: '1.1' }
  expect(await deps.control.isBusy(thread, 10_000)).toBe(busy)
})

describe('writes left uncertain', () => {
  const write = { id: 7, type: 'crm.create', keyed: false }
  const uncertain = [write]
  const texts = (t: ReturnType<typeof setup>) => t.publisher.replies.map(r => plainText(r.text))
  const notice = expect.stringContaining('#7 `crm.create`')

  it.each(['completed', 'failed'] as const)('are stated once the run %s', async status => {
    const t = setup({ status, output: 'All done.', answeredToolIds: ['t1'], uncertain })
    await continueRun(t.deps, q(1), 5000)
    expect(texts(t)).toEqual([expect.any(String), notice])
    expect(t.checkpoints.items.size).toBe(0)
  })

  it('are carried over a hand-over, not stated yet', async () => {
    const yielded = { status: 'yielded', output: '', answeredToolIds: ['t1'], uncertain } as const
    const t = setup(yielded, 1000, checkpoint({ uncertain: [{ ...write, id: 6 }] }))
    await continueRun(t.deps, q(1), 5000)
    expect(t.requests[0]?.uncertain).toEqual([{ ...write, id: 6 }])
    expect(t.checkpoints.items.get(`${group}#run-s`)?.uncertain).toEqual(uncertain)
    expect(texts(t)).toEqual([])
  })

  it('are kept by a mid-run checkpoint', async () => {
    const t = setup(done)
    t.deps.resume.resume = async (_, r) => {
      await r.onCheckpoint?.({ cursor: 'e2', answeredToolIds: ['t1'], uncertain })
      throw new Error('boom')
    }
    await continueRun(t.deps, q(1), 5000).catch(() => {})
    expect(t.checkpoints.items.get(`${group}#run-s`)?.uncertain).toEqual(uncertain)
  })

  it('are stated when the run is over its cap', async () => {
    const t = setup(done, 20_000, checkpoint({ uncertain }))
    await continueRun(t.deps, q(1), 5000)
    expect(texts(t)).toEqual([RUN_CAP_TEXT, notice])
  })

  it('are stated by a redelivery that finds only the result posted', async () => {
    const t = setup(done, 1000, checkpoint({ posted: true, uncertain }))
    await continueRun(t.deps, q(1), 5000)
    expect(texts(t)).toEqual([notice])
  })

  it('are stated on a stop, unless the run never left its first invocation', async () => {
    const t = setup(done, 1000, checkpoint({ uncertain }))
    await stopCheckpointed(t.deps, message)
    expect(texts(t)).toEqual([notice])
    const ended = setup(done, 1000, checkpoint({ uncertain, continuation: 0 }))
    await stopCheckpointed(ended.deps, message)
    expect(texts(ended)).toEqual([])
  })
})
