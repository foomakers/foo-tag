import { testAdmission } from '../test-utils/test-admission.js'
import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { createLogger, plainText } from '@learnn/shared'
import {
  openTestDb,
  SqliteInputStore,
  SqliteConnectorState,
  SqliteWorkQueue,
  runConnectorMigrations,
} from '@learnn/storage-sqlite'
import { presentConnectorNotice } from '@learnn/collaboration'
import { type ConnectorNotice, type ConnectorStateStore, type WorkQueue } from '@learnn/connectors'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { postStatus, makeConnectorNotifier, startConnectorRecovery } from '../skills/dispatch.js'
import { RecordingPublisher } from '../test-utils/fake-skill-executor.js'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'

// r1-g4 / r0-3: production wiring of connector state — status reporting, notify→thread, recovery probe.
// Helpers migrate explicitly so each witness fails only for its own wiring defect; r1-g4-w9 alone
// covers "openDb applies the tables" at the session level.
const ctx = { channelId: 'C1', threadTs: 'T1', repo: 'learnn/foo-tag' }
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function stores() {
  const db = openTestDb()
  runConnectorMigrations(db)
  return { db, state: new SqliteConnectorState(db), queue: new SqliteWorkQueue(db) }
}

describe('status reports connector state (AC-2/AC-4, T-7)', () => {
  it('r1-g4-w1: postStatus with a revoked connector shows state, reason, queue depth and blocked skills', async () => {
    const { state, queue } = stores()
    await state.markUnavailable('github', 'revoked')
    await queue.enqueue('github', 'a')
    await queue.enqueue('github', 'b')
    const publisher = new RecordingPublisher()
    await postStatus(
      { inputs: { pendingCount: () => 0 }, publisher, connectors: { state, queue } },
      ctx,
    )
    const text = plainText(publisher.replies[0]?.text ?? '')
    expect(text).toContain('Connector `github`')
    expect(text).toContain('unavailable')
    expect(text).toContain('key revoked')
    expect(text).toContain('queued: 2')
    expect(text).toContain('skills blocked')
  })

  it('r1-g4-w2: a transient-timeout connector shows unavailable + queue depth, not skills blocked', async () => {
    const { state, queue } = stores()
    await state.markUnavailable('github', 'transient-timeout')
    await queue.enqueue('github', 'a')
    const publisher = new RecordingPublisher()
    await postStatus(
      { inputs: { pendingCount: () => 0 }, publisher, connectors: { state, queue } },
      ctx,
    )
    const text = plainText(publisher.replies[0]?.text ?? '')
    expect(text).toContain('Connector `github`: unavailable')
    expect(text).toContain('queued: 1')
    expect(text).not.toContain('skills blocked')
  })

  it('r1-g4-c1: postStatus without connectors is unchanged (no connector line)', async () => {
    const publisher = new RecordingPublisher()
    await postStatus({ inputs: { pendingCount: () => 0 }, publisher }, ctx)
    expect(publisher.replies[0]?.text).not.toContain('Connector')
  })

  it('r1-g4-w10: an available connector with an empty queue is reported available, queued 0', async () => {
    const { state, queue } = stores()
    await state.markAvailable('github')
    const publisher = new RecordingPublisher()
    await postStatus(
      { inputs: { pendingCount: () => 0 }, publisher, connectors: { state, queue } },
      ctx,
    )
    expect(plainText(publisher.replies[0]?.text ?? '')).toContain(
      'Connector `github`: available, queued: 0',
    )
  })
})

async function pipelineDeps(withCommands: boolean) {
  const { state, queue } = stores()
  await state.markUnavailable('github', 'revoked')
  await queue.enqueue('github', 'a')
  const publisher = new FakeConversationPublisher()
  const deps: MentionPipelineDeps & {
    connectors: { state: ConnectorStateStore; queue: WorkQueue }
  } = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic: new FakeAnthropicClient({ reply: 'unused' }),
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    connectors: { state, queue },
  }
  if (withCommands) {
    deps.commands = {
      skills: { runnable: [], errors: [] },
      admission: await testAdmission(publisher),
    }
  }
  return { deps, publisher }
}

describe('agent status mention carries the connector line (r0-3, T-7)', () => {
  it('r1-g4-w3: production-shaped mention pipeline (no commands) with connectors', async () => {
    const { deps, publisher } = await pipelineDeps(false)
    await handleMention(deps, makeChannelMessage({ ts: '910.1', text: 'status' }))
    expect(publisher.replies).toHaveLength(1)
    const text = plainText(publisher.replies[0]?.text ?? '')
    expect(text).toContain('Connector `github`')
    expect(text).toContain('key revoked')
    expect(text).toContain('queued: 1')
  })

  it('r1-g4-w4: mention pipeline with commands wired and connectors', async () => {
    const { deps, publisher } = await pipelineDeps(true)
    await handleMention(deps, makeChannelMessage({ ts: '911.1', text: 'status' }))
    expect(publisher.replies).toHaveLength(1)
    expect(plainText(publisher.replies[0]?.text ?? '')).toContain('Connector `github`')
    expect(publisher.replies[0]?.text).toContain('skills blocked')
  })
})

describe('notify is bound to thread posting (r0-3)', () => {
  const unavailable: ConnectorNotice = {
    connector: 'github',
    event: 'unavailable',
    reason: 'revoked',
  }
  const recovered: ConnectorNotice = { connector: 'github', event: 'recovered' }

  it('r1-g4-w5: an unavailable notice is posted once in the thread, rendered by presentConnectorNotice', async () => {
    const publisher = new RecordingPublisher()
    makeConnectorNotifier(publisher, { channelId: 'C1', threadTs: 'T1' })(unavailable)
    await tick()
    expect(publisher.replies).toEqual([
      { channelId: 'C1', threadTs: 'T1', text: presentConnectorNotice(unavailable) },
    ])
  })

  it('r1-g4-w6: a recovered notice is posted in the thread', async () => {
    const publisher = new RecordingPublisher()
    makeConnectorNotifier(publisher, { channelId: 'C1', threadTs: 'T1' })(recovered)
    await tick()
    expect(publisher.replies).toEqual([
      { channelId: 'C1', threadTs: 'T1', text: presentConnectorNotice(recovered) },
    ])
  })
})

describe('recovery probe is scheduled (r0-3, AC-5)', () => {
  afterEach(async () => vi.useRealTimers())

  async function recovery(reason: 'revoked' | 'transient-timeout', probe: () => Promise<unknown>) {
    const { state, queue } = stores()
    await state.markUnavailable('github', reason)
    await queue.enqueue('github', 'job-1')
    const handled: string[] = []
    const notices: ConnectorNotice[] = []
    const handle = startConnectorRecovery({
      state,
      queue,
      handler: async payload => {
        handled.push(payload)
      },
      notify: n => notices.push(n),
      probe,
      intervalMs: 1000,
    })
    return { state, queue, handled, notices, handle }
  }

  it('r1-g4-w7: a transient-timeout connector is probed on the interval, recovers and drains its queue', async () => {
    vi.useFakeTimers()
    const probe = vi.fn(async () => undefined)
    const { state, handled, notices, handle } = await recovery('transient-timeout', probe)
    await vi.advanceTimersByTimeAsync(1000)
    handle.stop()
    expect(probe).toHaveBeenCalled()
    expect((await state.get('github')).status).toBe('available')
    expect(handled).toEqual(['job-1'])
    expect(notices).toEqual([{ connector: 'github', event: 'recovered' }])
  })

  it('r1-g4-w8: stop() cancels the schedule — no probe after it', async () => {
    vi.useFakeTimers()
    const probe = vi.fn(async () => undefined)
    const { handle } = await recovery('transient-timeout', probe)
    handle.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(probe).not.toHaveBeenCalled()
  })

  it('r1-g4-w11: a revoked connector is never probed and stays unavailable', async () => {
    vi.useFakeTimers()
    const probe = vi.fn(async () => undefined)
    const { state, handled, handle } = await recovery('revoked', probe)
    await vi.advanceTimersByTimeAsync(3000)
    handle.stop()
    expect(probe).not.toHaveBeenCalled()
    expect((await state.get('github')).status).toBe('unavailable')
    expect(handled).toEqual([])
  })

  it('r1-g4-w12: a failing probe keeps the connector unavailable and the work queued', async () => {
    vi.useFakeTimers()
    const probe = vi.fn(async () => {
      throw new Error('still down')
    })
    const { state, queue, handled, handle } = await recovery('transient-timeout', probe)
    await vi.advanceTimersByTimeAsync(1000)
    handle.stop()
    expect((await state.get('github')).status).toBe('unavailable')
    expect(await queue.depth('github')).toBe(1)
    expect(handled).toEqual([])
  })
})

describe('production db has the connector tables (r0-3)', () => {
  it('r1-g4-w9: ConnectorStateStore/WorkQueue work on a db from openDb with no explicit migration', async () => {
    const db = openTestDb()
    const state = new SqliteConnectorState(db)
    await state.markUnavailable('github', 'revoked')
    await new SqliteWorkQueue(db).enqueue('github', 'a')
    expect((await state.get('github')).reason).toBe('revoked')
  })
})
