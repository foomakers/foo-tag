import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { presentUnauthorized } from '@learnn/collaboration'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { DockerPiSandboxProvider, ManagedAgentsSandboxProvider } from '@learnn/execution'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { jobKey, RealAnthropicClient, setLimit } from '@learnn/session'
import { FakeSkillExecutor, scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, plainText, type AgentId, type EnvironmentItem } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'
import { configuredProvider } from '../sandbox.js'
import { executeRequest, type ExecuteDeps } from '../runner/execute.js'
import { handoffConversation } from '../runner/handoff.js'
import { InMemoryRunQueue } from '../runner/queue.js'
import { decodeRequest, encodeRequest } from '../runner/request.js'
import { repositoriesReader } from '../repositories.js'

const channelId = 'C_MANY'
const threadTs = '1700000000.000100'
const { teamId } = makeChannelMessage()
const thread = { teamId, channelId, threadTs }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const environment = (agent: AgentId, model: string): EnvironmentItem => ({
  ...{ id: `env-${agent}`, name: `Env ${agent}`, agent, provider: 'anthropic', model },
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
})

/** The serverless wiring: the sandbox settings come from the secrets, not from the process. */
async function wire(agent: AgentId, over: Partial<EnvironmentItem> = {}) {
  for (const name of ['SANDBOX_PROVIDER', 'ANTHROPIC_AGENT_ID', 'ANTHROPIC_ENVIRONMENT_ID'])
    vi.stubEnv(name, undefined)
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  const members = { allowlist: ['U_HUMAN'], admins: [] }
  const config = makeTestConfig({
    github: { app: { id: '1', privateKey: 'fixture' } },
    commandAllowlist: ['U_HUMAN'],
    channels: [{ channelId, ...members }],
  })
  const item = { ...environment(agent, config.anthropic.model), ...over }
  await ports.config.putEnvironment(item)
  await ports.config.setOrgDefaultEnvironment(item.id)
  await ports.config.putChannelDefaults({ channelId, repos: ['org/web'], defaultRepo: 'org/web' })
  const coordinator = scriptCoordinator({
    verdict: { verdict: 'needs-sandbox', confidence: 'high' },
  })
  vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
    coordinator.complete.bind(coordinator),
  )
  const managed = vi
    .spyOn(ManagedAgentsSandboxProvider.prototype, 'startJob')
    .mockRejectedValue(new Error('fixture startup refused'))
  const docker = vi.spyOn(DockerPiSandboxProvider.prototype, 'startJob')
  const publisher = new FakeConversationPublisher()
  const slack = recordingProgress()
  const client = {
    publisher: Object.assign(new FakeQuestionPublisher(), {
      addReaction: async () => {},
      publishInThread: publisher.publishInThread.bind(publisher),
    }),
    progress: slack.progress,
  }
  const skill = new FakeSkillExecutor(() => ({ status: 'stopped', output: '' }))
  const conversation = vi.fn(async () => true)
  const stop = vi.fn(async () => {})
  const frontmatter = { name: 'refine', description: 'x', connectors: [], levels: [] }
  const core = await compose(config, createLogger('silent'), routeChat({ slack: client }), {
    env: {
      SANDBOX_PROVIDER: 'managed-agents',
      ANTHROPIC_AGENT_ID: 'agent',
      ANTHROPIC_ENVIRONMENT_ID: 'env',
    },
    handoff: { skill, conversation, stop },
    githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
    storage: () => ({ ports, dataDir: '/tmp' }),
    checkout: async () => ({
      commit: 'a'.repeat(40),
      skills: { runnable: [{ name: 'refine', path: 'SKILL.md', frontmatter }], errors: [] },
      githubTracker: false,
      adoption: '',
    }),
    recovery: false,
  })
  let n = 0
  const say = (text: string) =>
    core.dispatch(
      makeChannelMessage({
        ...{ channelId, threadTs, text, addressed: true },
        eventId: `Ev-${++n}`,
        ts: `1700000001.00000${n}`,
      }),
    )
  const said = () => plainText(JSON.stringify([publisher.replies, slack.posts, slack.updates]))
  const saved = () => ports.collaboration.threadSettings.getThreadSettings(thread)
  const { provider, setupScript, variables } = item
  const chosen = { environmentId: item.id, agent, provider, model: item.model }
  const snapshot = { ...chosen, setupScript, variables }
  return { core, ports, say, said, saved, managed, docker, skill, conversation, stop, snapshot }
}

const requests = [
  ['a request that needs code', 'fix the login'],
  ['a skill', 'run refine: #7'],
] as const

describe('an environment on pi', () => {
  it('rechecks membership before using a pending zero-timeout restore on the runner', async () => {
    const run = await wire('pi', { autoStopMinutes: 0 })
    const store = run.ports.execution.threadSandboxes
    const pendingPatch = { name: 'web-20261225-abcdef123456', baseCommit: 'beef'.repeat(10) }
    await store.put({
      conversation: jobKey(thread),
      agent: 'pi',
      sandboxId: 'old',
      state: 'stopped',
      startedAt: 0,
      results: [],
      pendingPatch,
    })
    run.docker.mockRejectedValue(new Error('unexpected launch'))
    await run.core.converse({
      thread,
      repo: 'org/web',
      prompt: 'add tests',
      userId: 'U_REMOVED',
      snapshot: { ...run.snapshot, autoStopMinutes: 0 },
    })
    expect(run.said()).toContain(presentUnauthorized())
    expect(run.docker).not.toHaveBeenCalled()
    expect(await store.get(jobKey(thread))).toMatchObject({ pendingPatch })
  })

  it('dispatches a named patch to the runner without confirming it before startup', async () => {
    const run = await wire('pi')
    const patch = { name: 'web-20261225-abcdef123456', baseCommit: 'beef'.repeat(10) }
    const repo = 'org/web'
    await run.ports.execution.patches.create({
      ...patch,
      ...{ teamId, channelId, repo, objectKey: 'patches/private', hash: 'a'.repeat(64) },
      expiresAt: Date.now() + 60_000,
    })
    await run.say(`restore ${patch.name}`)
    expect(run.conversation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ thread, repo, patch, snapshot: run.snapshot, userId: 'U_HUMAN' }),
    )
    expect(run.said()).not.toMatch(/restored|beefbee|patches\/private/i)
    expect(await run.saved()).toEqual({})
  })

  it('denies a queued restore when membership was revoked after ingress', async () => {
    const run = await wire('pi')
    const patch = { name: 'web-20261225-abcdef123456', baseCommit: 'beef'.repeat(10) }
    await run.ports.execution.patches.create({
      ...patch,
      teamId,
      channelId,
      repo: 'org/web',
      objectKey: 'patches/private',
      hash: 'a'.repeat(64),
      expiresAt: Date.now() + 60_000,
    })
    await run.say(`restore ${patch.name}`)
    expect(run.conversation).toHaveBeenCalledOnce()
    const queue = new InMemoryRunQueue()
    const send = handoffConversation({
      queue,
      runs: run.ports.session,
      starter: { start: async () => {} },
    })
    const queued = run.conversation.mock.calls[0] as unknown as [Parameters<typeof send>[0]]
    expect(await send(queued[0])).toBe(true)
    await run.ports.collaboration.allowlist.remove(channelId, 'U_HUMAN', 'allowlist')
    const get = vi.spyOn(run.ports.execution.patches, 'get')
    const [item] = await queue.receive(1)
    const deps = {
      agents: run.ports.config,
      threads: run.ports.collaboration.threadSettings,
      repositories: repositoriesReader({ channels: [] }, run.ports.config),
      runs: run.ports.session,
      converse: run.core.converse,
      publisher: { publishInThread: vi.fn() },
    } as unknown as ExecuteDeps
    await executeRequest(deps, decodeRequest(encodeRequest(item!.request)))
    expect(run.said()).toContain(presentUnauthorized())
    expect(get).not.toHaveBeenCalled()
    expect(run.docker).not.toHaveBeenCalled()
    expect(deps.publisher.publishInThread).not.toHaveBeenCalled()
  })

  it('hands code requests and skills to the runner, never building docker-pi here', async () => {
    const run = await wire('pi')
    await run.say('fix the login')
    expect(run.conversation).toHaveBeenCalledExactlyOnceWith({
      thread,
      before: { eventId: 'Ev-1', eventTs: '1700000001.000001' },
      repo: 'org/web',
      prompt: 'fix the login',
      userId: 'U_HUMAN',
      snapshot: run.snapshot,
    })
    await run.say('run refine: #7')
    expect(run.skill.invocations).toMatchObject([
      { repo: 'org/web', start: { provider: 'docker-pi', snapshot: run.snapshot } },
    ])
    expect(run.managed).not.toHaveBeenCalled()
    expect(run.docker).not.toHaveBeenCalled()
    expect(await run.core.providerOf(thread)).toBe('docker-pi')
  })

  it('hands its network rules over with both', async () => {
    const network = { level: 'allowlist' as const, domains: ['github.com'] }
    const run = await wire('pi', { network })
    for (const [, text] of requests) await run.say(text)
    const snapshot = expect.objectContaining({ network })
    expect(run.conversation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ snapshot }))
    expect(run.skill.invocations).toMatchObject([{ start: { snapshot } }])
  })

  it('replies once if the queued turn cannot read its context, without starting a sandbox', async () => {
    const run = await wire('pi')
    vi.spyOn(run.ports.execution.threadSandboxes, 'get').mockRejectedValueOnce(
      new Error('private storage details'),
    )
    await expect(
      run.core.converse({
        thread,
        repo: 'org/web',
        prompt: 'add tests',
        snapshot: run.snapshot,
        before: { eventId: 'Ev-2', eventTs: '1700000001.000002' },
        context: 'stale context',
      }),
    ).resolves.toBeUndefined()
    expect(run.said().match(/please try again/gi)).toHaveLength(1)
    expect(run.said()).not.toContain('private storage details')
    expect(run.managed).not.toHaveBeenCalled()
    expect(run.docker).not.toHaveBeenCalled()
    expect(await run.saved()).toEqual({})
  })

  it('close reaches the sandbox that waits on the runner (#165)', async () => {
    const run = await wire('pi')
    const { threadSandboxes } = run.ports.execution
    const conversation = jobKey(thread)
    await threadSandboxes.put({
      ...{ conversation, agent: 'pi', sandboxId: 'box', state: 'idle', results: [] },
      ...{ startedAt: Date.now(), snapshot: run.snapshot },
    })
    await run.say('close')
    expect(run.stop).toHaveBeenCalledExactlyOnceWith(thread)
    expect(await threadSandboxes.get(conversation)).toMatchObject({ state: 'stopped' })
  })
})

describe('an environment on Managed Agents', () => {
  it.each(requests)(
    'starts %s here with its snapshot; a failed start locks nothing',
    async (_, text) => {
      const run = await wire('managed-agents')
      await run.say(text)
      expect(run.managed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ repo: 'org/web', snapshot: run.snapshot }),
      )
      expect(run.conversation).not.toHaveBeenCalled()
      expect(run.skill.invocations).toEqual([])
      expect(await run.saved()).toEqual({})
    },
  )

  it.each(requests)('starts %s only without a budget limit', async (_, text) => {
    const run = await wire('managed-agents')
    await setLimit(run.ports.session, 'day', 1_000_000)
    await run.say(text)
    expect(run.managed).not.toHaveBeenCalled()
    expect(run.said()).toContain('Budget block')
  })

  it('locks the thread when a skill sandbox exists', async () => {
    const run = await wire('managed-agents')
    run.managed.mockResolvedValue({ jobId: 's1' })
    vi.spyOn(ManagedAgentsSandboxProvider.prototype, 'sendInput').mockResolvedValue()
    vi.spyOn(ManagedAgentsSandboxProvider.prototype, 'events').mockImplementation(
      async function* () {
        yield { type: 'completed', jobId: 's1' }
      },
    )
    vi.spyOn(ManagedAgentsSandboxProvider.prototype, 'result').mockResolvedValue({
      ...{ jobId: 's1', status: 'completed', output: 'done' },
    })
    await run.say('run refine: #7')
    expect(await run.saved()).toEqual({
      ...{ repo: 'org/web', repoLocked: true, environmentId: run.snapshot.environmentId },
      ...{ lockedAgent: 'managed-agents', model: run.snapshot.model },
    })
  })
})

it.each(requests)(
  'refuses %s when the model is not allowed, listing the valid ones',
  async (_, text) => {
    const run = await wire('managed-agents', { model: 'gone' })
    await run.say(text)
    expect(run.managed).not.toHaveBeenCalled()
    expect(run.said()).toMatch(/`gone` is not available in environment `Env managed-agents`/)
    expect(run.said()).toContain(makeTestConfig().anthropic.model)
  },
)

describe('configuredProvider', () => {
  it('takes the provider of the environment, and finds the one that owns a job', async () => {
    const pi = Object.assign(new InMemoryFakeSandboxProvider(), {
      has: (jobId: string) => jobId === 'fake-job-1',
    })
    const env = { ANTHROPIC_AGENT_ID: 'agent', ANTHROPIC_ENVIRONMENT_ID: 'env' }
    const provider = configuredProvider(makeTestConfig(), undefined, {
      env,
      docker: () => pi,
    })
    expect(provider('C1', 'docker-pi')).toBe(pi)
    expect(provider('C1', 'managed-agents')).toBeInstanceOf(ManagedAgentsSandboxProvider)
    expect(() => provider('C1')).toThrow() // No SANDBOX_PROVIDER.
    await pi.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'x' })
    expect(provider.ownerOf('fake-job-1')).toBe(pi)
    expect(provider.ownerOf('other')).toBeUndefined()
  })
})
