import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DockerLifecycle, DockerPiSandboxProvider, type SandboxSnapshot } from '@learnn/execution'
import { FakeDockerRuntime, fakeProviderProxies } from '@learnn/execution/test-utils'
import { plainText } from '@learnn/shared'
import { FakeConversationPublisher } from '@learnn/shared/test-utils'
import { jobKey, type JobStore, type SkillExecutor } from '@learnn/session'
import { executeRequest, stopRun, type ExecuteDeps } from '../execute.js'
import { handoffConversation } from '../handoff.js'
import { InMemoryRunQueue } from '../queue.js'
import { decodeRequest, encodeRequest, type RunRequest } from '../request.js'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { repositoriesReader } from '../../repositories.js'

const request: RunRequest = {
  id: 'r1',
  threadTs: '1.1',
  teamId: 'T1',
  invocation: {
    channelId: 'C1',
    repo: 'o/r',
    skill: 'refine',
    input: 'go',
    grants: { connectors: [], levels: [] },
  },
}
const target = { teamId: 'T1', channelId: 'C1', threadTs: '1.1' }

function setup(executor: SkillExecutor, publishSkill?: ExecuteDeps['runtimeFor']) {
  const publisher = new FakeConversationPublisher()
  const stop = vi.fn(async () => {})
  const { config, session, collaboration } = openSqliteStorage().ports
  const jobs = { get: (key: string) => (key === jobKey(target) ? { jobId: 'job-1' } : null) }
  const deps = {
    runtimeFor: publishSkill ?? (() => ({ skills: { runnable: [], errors: [] }, executor })),
    scope: { jobs },
    provider: { stop },
    publisher,
    botName: 'bot',
    runs: session,
    agents: config,
    threads: collaboration.threadSettings,
    repositories: repositoriesReader({ channels: [{ channelId: 'C1', repo: 'o/r' }] }, config),
  } as unknown as ExecuteDeps
  return { config, deps, publisher, stop, session, threads: collaboration.threadSettings }
}

describe('executeRequest', () => {
  it('refuses a legacy queued conversation in an exclusive personal channel', async () => {
    const run = vi.fn()
    const converse = vi.fn(async () => {})
    const { deps, publisher, session } = setup({ run })
    await session.putThreadRun({
      teamId: '',
      channelId: 'C1',
      threadTs: '1.1',
      id: 'old-request',
      state: 'queued',
      at: new Date().toISOString(),
    })
    await executeRequest(
      { ...deps, converse, personalOnly: (team, channel) => team === '' && channel === 'C1' },
      {
        id: 'old-request',
        threadTs: '1.1',
        conversation: { channelId: 'C1', repo: 'o/r', prompt: 'go' },
      },
    )
    expect(run).not.toHaveBeenCalled()
    expect(converse).not.toHaveBeenCalled()
    expect(publisher.replies[0]?.text).toContain('No paid fallback.')
    expect(await session.threadRuns()).toEqual({ available: true, value: [] })
  })

  it('carries only a patch reference through the queue', async () => {
    const { deps, session } = setup({ run: async () => ({ status: 'stopped', output: '' }) })
    const queue = new InMemoryRunQueue()
    const send = handoffConversation({ runs: session, queue, starter: { start: async () => {} } })
    const patch = { name: 'r-20261225-abcdef123456', baseCommit: 'b'.repeat(40) }
    const run = { thread: target, repo: 'o/r', prompt: 'restore', userId: 'U1', patch }
    expect(await send(run)).toBe(true)
    const [message] = await queue.receive(1)
    const queued = decodeRequest(encodeRequest(message!.request))
    const received: unknown[] = []
    await executeRequest({ ...deps, converse: async input => void received.push(input) }, queued)
    expect(received).toMatchObject([run])
  })

  it('rejects a floating patch base in a queued conversation', () => {
    const patch = { name: 'r-20261225-abcdef123456', baseCommit: 'HEAD' }
    const conversation = { channelId: 'C1', repo: 'o/r', prompt: 'restore', patch }
    const body = JSON.stringify({ id: 'r1', teamId: 'T1', threadTs: '1.1', conversation })
    expect(() => decodeRequest(body)).toThrow('Invalid run request')
  })

  it('runs an image build on the runner without creating a thread run or posting a reply', async () => {
    const run = vi.fn()
    const { deps, publisher, session } = setup({ run })
    const buildAgent = vi.fn(async () => {
      expect(await session.threadRuns()).toEqual({ available: true, value: [] })
    })
    await executeRequest({ ...deps, buildAgent }, { id: 'attempt', build: 'claude-code' })
    expect(buildAgent).toHaveBeenCalledExactlyOnceWith('attempt')
    expect(run).not.toHaveBeenCalled()
    expect(publisher.replies).toEqual([])
  })

  it.each(['skill', 'conversation'])(
    'checks the originating channel before running a queued %s',
    async kind => {
      const run = vi.fn(async () => ({ status: 'completed' as const, output: 'done' }))
      const converse = vi.fn(async () => {})
      const { config, deps, publisher } = setup({ run })
      await config.putChannelDefaults({ channelId: 'C2', repos: ['o/r'] })
      await config.putChannelDefaults({ channelId: 'C1', repos: [] })
      const queued =
        kind === 'skill'
          ? request
          : {
              id: 'r2',
              teamId: 'T1',
              threadTs: '1.1',
              conversation: { channelId: 'C1', repo: 'o/r', prompt: 'go' },
            }

      await executeRequest({ ...deps, converse }, queued)

      expect(run).not.toHaveBeenCalled()
      expect(converse).not.toHaveBeenCalled()
      expect(publisher.replies).toEqual([
        expect.objectContaining({
          channelId: 'C1',
          threadTs: '1.1',
          text: expect.stringContaining('nothing was started'),
        }),
      ])
    },
  )

  it('runs the invocation in the thread scope and posts the answer', async () => {
    const run = vi.fn(async () => ({ status: 'completed' as const, output: 'done' }))
    const { deps, publisher } = setup({ run })
    await executeRequest(deps, request)
    expect(run).toHaveBeenCalledWith(
      request.invocation,
      expect.objectContaining({ channelId: 'C1', threadTs: '1.1', teamId: 'T1' }),
    )
    expect(publisher.replies).toHaveLength(1)
  })

  it('runs a skill with the environment it was asked with', async () => {
    const run = vi.fn(async () => ({ status: 'completed' as const, output: 'done' }))
    const { deps } = setup({ run })
    const snapshot = { environmentId: 'e1', agent: 'pi', model: 'gpt-x' } as never
    await executeRequest(deps, { ...request, snapshot })
    const start = { ok: true, provider: 'docker-pi', snapshot }
    expect(run).toHaveBeenCalledWith({ ...request.invocation, start }, expect.anything())
  })

  it('runs a conversation with the plugin skills it was handed', async () => {
    const { deps } = setup({ run: vi.fn() })
    const converse = vi.fn(async () => {})
    const plugins = [
      {
        ...{ repo: 'acme/skills', commit: 'a'.repeat(40), plugin: 'flow' },
        ...{ name: 'notes', dir: 'p/skills/notes' },
      },
    ]
    const conversation = { channelId: 'C1', repo: 'o/r', prompt: 'fix it', plugins }
    await executeRequest({ ...deps, converse }, { id: 'r2', threadTs: '1.1', conversation })
    expect(converse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ plugins }))
  })

  it('runs a conversation, shown as running until it ends', async () => {
    const { deps, publisher, session } = setup({ run: vi.fn() })
    let during: unknown
    const converse = vi.fn(async () => void (during = await session.threadRuns()))
    const conversation = { channelId: 'C1', repo: 'o/r', prompt: 'fix it', userId: 'U1' }
    await executeRequest(
      { ...deps, converse },
      { ...{ id: 'r2', teamId: 'T1', threadTs: '1.1' }, conversation },
    )
    expect(converse).toHaveBeenCalledExactlyOnceWith({
      ...{ thread: target, repo: 'o/r', prompt: 'fix it', userId: 'U1', snapshot: undefined },
    })
    expect(during).toMatchObject({ value: [{ ...target, id: 'r2', state: 'running' }] })
    expect(await session.threadRuns()).toEqual({ available: true, value: [] })
    expect(publisher.replies).toEqual([])
  })

  it('gives a conversation its thread context (#165)', async () => {
    const { deps } = setup({ run: vi.fn() })
    const converse = vi.fn(async () => {})
    const conversation = { channelId: 'C1', repo: 'o/r', prompt: 'fix it', context: 'earlier' }
    const work = { ...{ id: 'r2', teamId: 'T1', threadTs: '1.1' }, conversation }
    await executeRequest({ ...deps, converse }, work)
    expect(converse).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ prompt: 'fix it', context: 'earlier' }),
    )
  })

  it('says why a planned skill was refused', async () => {
    const { deps, publisher } = setup({
      run: async () => ({ status: 'failed', output: '', notice: 'Not available.' }),
    })
    await executeRequest(deps, request)
    expect(publisher.replies.map(r => r.text)).toEqual(['Not available.'])
  })

  it('replies that the session could not start when the executor fails (self-test red)', async () => {
    const { deps, publisher } = setup({
      run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }),
    })
    await executeRequest(deps, request)
    expect(JSON.stringify(publisher.replies)).toContain("couldn't start the skill session")
  })

  it('posts nothing for a stopped run', async () => {
    const { deps, publisher } = setup({ run: async () => ({ status: 'stopped', output: '' }) })
    await executeRequest(deps, request)
    expect(publisher.replies).toHaveLength(0)
  })

  it.each(['completed', 'stopped', 'failed'] as const)(
    'states the writes a %s skill left uncertain',
    async status => {
      const uncertain = [{ id: 7, type: 'crm.create', keyed: false }]
      const { deps, publisher } = setup({ run: async () => ({ status, output: 'ok', uncertain }) })
      await executeRequest(deps, request)
      expect(plainText(publisher.replies.at(-1)?.text ?? '')).toContain('#7 `crm.create`')
    },
  )

  it('stopRun stops the thread container; no run is a no-op', async () => {
    const { deps, stop } = setup({ run: async () => ({ status: 'stopped', output: '' }) })
    await stopRun(deps, target)
    expect(stop).toHaveBeenCalledWith('job-1', 'C1')
    await stopRun(deps, { ...target, threadTs: '2.2' })
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('keeps a pending ordinary stop scoped to the ordinary container', async () => {
    const { deps, stop } = setup({ run: vi.fn() })
    const personal = { reserve: vi.fn(), execute: vi.fn(), stop: vi.fn() }
    await stopRun({ ...deps, personal }, target)
    expect(stop).toHaveBeenCalledWith('job-1', 'C1')
    expect(personal.stop).not.toHaveBeenCalled()
  })

  it('stops the idle conversation after a skill took the job slot, leaving other threads alone', async () => {
    const { deps } = setup({ run: vi.fn() })
    const runtime = new FakeDockerRuntime()
    const provider = new DockerPiSandboxProvider({
      ...fakeProviderProxies(),
      lifecycle: new DockerLifecycle(runtime),
      resolveMount: async () => ({ commit: 'abc', skills: [] }),
      prepareWorkspace: async () => mkdtemp(join(tmpdir(), 'runner-stop-')),
      image: 'learnn/pi:1.4.0',
    })
    onTestFinished(() => provider.stopKept())
    const run = async (key?: string) => {
      const keep = key && { key, minutes: 5 }
      const { jobId } = await provider.startJob({
        channelId: 'C1',
        repo: 'o/r',
        prompt: 'go',
        ...(keep && { keep }),
      })
      runtime.pis.get(jobId)!.settle()
      await Array.fromAsync(provider.events(jobId))
      return jobId
    }
    await run(jobKey(target))
    const other = await run(jobKey({ ...target, teamId: 'T2' }))
    const jobId = await run()
    const jobs: JobStore = {
      get: () => ({ jobId, activeRunId: null, status: 'open', blocks: [], queuedInputs: [] }),
      set: () => {},
    }
    expect(provider.kept).toBe(2)
    await stopRun({ ...deps, provider, scope: { ...deps.scope, jobs } }, target)
    expect(runtime.running).toEqual([other])
  })

  it('a stop for a thread whose sandbox already ended is a no-op; a failed one is retried', async () => {
    const { deps, stop } = setup({ run: async () => ({ status: 'stopped', output: '' }) })
    stop.mockRejectedValue(new Error('job job-1 is not running'))
    const withRun = (activeRunId: string | null) => {
      const job = { jobId: 'job-1', status: 'done', blocks: [], queuedInputs: [], activeRunId }
      const jobs = { get: () => job, set: () => {} } as unknown as ExecuteDeps['scope']['jobs']
      return { ...deps, scope: { ...deps.scope, jobs } }
    }
    await expect(stopRun(withRun(null), target)).resolves.toBeUndefined()
    await expect(stopRun(withRun('run-1'), target)).rejects.toThrow('not running')
  })

  it.each<[string, () => Promise<{ status: 'completed'; output: string }>]>([
    ['completes', async () => ({ status: 'completed', output: 'done' })],
    ['fails', () => Promise.reject(new Error('boom'))],
  ])('records the thread as running until the run %s (#160)', async (_, end) => {
    let during: unknown
    const { deps, session } = setup({
      run: async () => {
        during = await session.threadRuns()
        return end()
      },
    })
    await session.putThreadRun({ ...target, id: 'r1', state: 'queued', at: '2026-12-24T10:00:00Z' })
    await executeRequest(deps, request)
    expect(during).toEqual({
      available: true,
      value: [{ ...target, id: 'r1', state: 'running', at: expect.any(String) }],
    })
    expect(await session.threadRuns()).toEqual({ available: true, value: [] })
  })
})

describe('sandbox lock at dequeue', () => {
  const snapshot: SandboxSnapshot = {
    environmentId: 'e1',
    agent: 'pi',
    provider: 'openai',
    model: 'gpt-x',
    setupScript: '',
    variables: [],
  }
  const conversation = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
  const queued = { id: 'r2', teamId: 'T1', threadTs: '1.1', conversation }

  const claude = {
    ...snapshot,
    agent: 'claude-code',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
  } as const
  const active = {
    id: 'claude-code',
    image: 'foo-claude-code:2.1.358',
    state: 'active',
    default: false,
  } as const

  it.each([queued, request])(
    'honors the Claude Code environment lock for queued $id',
    async work => {
      const starts: unknown[] = []
      const { config, deps, threads } = setup({
        run: async invocation => {
          starts.push(invocation.start?.snapshot)
          return { status: 'completed', output: 'done' }
        },
      })
      await config.putAgent(active, undefined)
      await threads.lockSandbox(target, claude)
      await executeRequest(
        { ...deps, converse: async run => void starts.push(run.snapshot) },
        { ...work, snapshot: claude },
      )
      expect(starts).toEqual([claude])
    },
  )

  it.each([queued, request])(
    'refuses queued $id if Claude Code was disabled in the meantime',
    async work => {
      const starts: string[] = []
      const { config, deps, publisher } = setup({
        run: async () => {
          starts.push('skill')
          return { status: 'completed', output: 'done' }
        },
      })
      await config.putAgent(active, undefined)
      await config.putAgent({ ...active, state: 'off' }, active)
      await executeRequest(
        { ...deps, converse: async () => void starts.push('conversation') },
        { ...work, snapshot: claude },
      )
      expect(starts).toEqual([])
      expect(publisher.replies).toHaveLength(1)
    },
  )

  it.each<RunRequest>([
    { ...queued, snapshot },
    { ...request, snapshot },
  ])('refuses queued $id when the thread is locked to another allowed repository', async work => {
    const run = vi.fn(async () => ({ status: 'completed' as const, output: 'done' }))
    const converse = vi.fn(async () => {})
    const { config, deps, publisher, threads } = setup({ run })
    await config.putChannelDefaults({ channelId: 'C1', repos: ['o/r', 'o/locked'] })
    await threads.lockRepository(target, 'o/locked')
    await threads.lockSandbox(target, snapshot)

    await executeRequest({ ...deps, converse }, work)

    expect(run).not.toHaveBeenCalled()
    expect(converse).not.toHaveBeenCalled()
    expect(publisher.replies[0]?.text).toContain('o/locked')
  })

  it.each<RunRequest>([
    { ...queued, snapshot },
    { ...request, snapshot },
    queued,
    { ...queued, snapshot: { ...snapshot, environmentId: 'e2' } },
  ])('refuses queued $id when it conflicts with the thread lock', async work => {
    const run = vi.fn(async () => ({ status: 'completed' as const, output: 'done' }))
    const converse = vi.fn(async () => {})
    const { deps, publisher, threads } = setup({ run })
    const agent = work.snapshot?.environmentId === 'e2' ? 'managed-agents' : 'pi'
    await threads.lockSandbox(target, { agent, environmentId: 'e2', model: 'claude-x' })

    await executeRequest({ ...deps, converse }, work)

    expect(run).not.toHaveBeenCalled()
    expect(converse).not.toHaveBeenCalled()
    expect(publisher.replies[0]?.text).toContain('already has a sandbox')
  })

  it('accepts model and effort changes for the locked pi environment', async () => {
    const { deps, threads } = setup({ run: vi.fn() })
    const converse = vi.fn(async () => {})
    await threads.lockRepository(target, 'o/r')
    await threads.lockSandbox(target, { ...snapshot, model: 'gpt-y', effort: 'low' })
    await executeRequest({ ...deps, converse }, { ...queued, snapshot })
    expect(converse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ snapshot }))
  })
})
