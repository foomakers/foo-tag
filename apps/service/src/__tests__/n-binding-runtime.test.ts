import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { boundChannel, FakeQuestionPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { compose, type ComposeOptions } from '../compose.js'
import { recordingLogger, RecordingPublisher } from '@learnn/session/test-utils'
import type { SkillRuntime } from '../skills.js'
import { dirname } from 'node:path'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'

// US-40 F2/F3: each channel binding resolves its own repository's mount, catalogue and executor.
const captured = vi.hoisted(() => ({
  options: undefined as undefined | { resolveMount: (repo: string) => Promise<unknown> },
}))
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    ManagedAgentsSandboxProvider: class {
      constructor(options: { resolveMount: (repo: string) => Promise<unknown> }) {
        captured.options = options
      }
    },
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const sha = (c: string) => c.repeat(40)

it('F2: resolveMount returns the requested repo checkout and refuses an unbound one', async () => {
  vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env')
  const { configuredProvider } = await import('../sandbox.js')
  const mounts: Record<string, { commit: string; skills: string[] }> = {
    'org/a': { commit: sha('a'), skills: ['sa'] },
    'org/b': { commit: sha('b'), skills: ['sb'] },
  }
  configuredProvider(makeTestConfig(), repo =>
    mounts[repo] ? Promise.resolve(mounts[repo]!) : null,
  )('C1')
  const { resolveMount } = captured.options!
  expect(await resolveMount('org/b')).toEqual(mounts['org/b'])
  expect(await resolveMount('org/a')).toEqual(mounts['org/a'])
  await expect(resolveMount('org/other')).rejects.toThrow('Unbound repository')
})

it('F3: each channel gets its own catalogue and executor', async () => {
  const { startCommands } = await import('../skills.js')
  const config = makeTestConfig({
    channels: [
      { channelId: 'C1', repo: 'org/a', allowlist: ['U1'], admins: [] },
      { channelId: 'C2', repo: 'org/b', allowlist: ['U2'], admins: [] },
    ],
  })
  const skill = (name: string) => ({
    name,
    path: `.agents/skills/${name}/SKILL.md`,
    frontmatter: { name, description: name, connectors: [], levels: [] },
  })
  const ran: string[] = []
  const runtime = (name: string): SkillRuntime => ({
    skills: async () => ({ runnable: [skill(name)], errors: [] }),
    executor: {
      run: async () => {
        ran.push(name)
        return { status: 'completed', output: name }
      },
    },
    publishSkill: async () => undefined,
  })
  const runtimes: Record<string, SkillRuntime> = { C1: runtime('skill-a'), C2: runtime('skill-b') }
  const db = openTestDb()
  const { commandsFor } = (await startCommands(
    {
      config,
      ports: sqlitePorts(db),
      dataDir: dirname(db.name),
      publisher: new RecordingPublisher(),
      logger: recordingLogger().logger,
    },
    channelId => runtimes[channelId]!,
  )) as {
    commandsFor: (id: string) => {
      skills: () => Promise<{ runnable: { name: string }[] }>
      executor: SkillRuntime['executor']
    }
  }
  expect((await commandsFor('C1').skills()).runnable.map(s => s.name)).toEqual(['skill-a'])
  expect((await commandsFor('C2').skills()).runnable.map(s => s.name)).toEqual(['skill-b'])
  const invocation = (channelId: string, repo: string) =>
    ({ channelId, repo, skill: 'x', input: '', grants: { connectors: [], levels: [] } }) as never
  await commandsFor('C2').executor.run(invocation('C2', 'org/b'))
  await commandsFor('C1').executor.run(invocation('C1', 'org/a'))
  expect(ran).toEqual(['skill-b', 'skill-a'])
  db.close()
})

it('R179-07 mounts the recovered snapshot without an explicit skills refresh', async () => {
  vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env')
  vi.stubGlobal('fetch', async () => Response.json({ sha: sha('a') }))
  const config = makeTestConfig({ github: { app: { id: '123', privateKey: 'fixture' } } })
  const checkout = vi.fn<NonNullable<ComposeOptions['checkout']>>()
  checkout.mockRejectedValueOnce(new Error('temporary clone failure')).mockResolvedValue({
    commit: sha('b'),
    skills: {
      runnable: [
        {
          name: 'refine',
          path: '.agents/skills/refine/SKILL.md',
          frontmatter: { name: 'refine', description: 'Refine', connectors: [], levels: [] },
        },
      ],
      errors: [],
    },
    githubTracker: true,
    adoption: '',
  })
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  await compose(
    config,
    recordingLogger().logger,
    {
      publisher: Object.assign(new FakeQuestionPublisher(), {
        addReaction: vi.fn(),
        publishInThread: vi.fn(),
      }),
      progress: recordingProgress().progress,
    },
    {
      checkout,
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'read-fixture' }),
      storage: () => ({ ports: sqlitePorts(db), dataDir: dirname(db.name) }),
      recovery: false,
    },
  )

  const { resolveMount } = captured.options!
  const { repo } = boundChannel(config)
  await expect(resolveMount(repo)).resolves.toEqual({ commit: sha('a'), skills: [] })
  const recovered = { commit: sha('b'), skills: ['refine'] }
  await expect(Promise.all([resolveMount(repo), resolveMount(repo)])).resolves.toEqual([
    recovered,
    recovered,
  ])
  expect(checkout).toHaveBeenCalledTimes(2)
})

it('R179-12 refreshes the App snapshot when the remote head changes', async () => {
  vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env')
  let head = sha('a')
  let reachable = true
  vi.stubGlobal('fetch', async () =>
    reachable ? Response.json({ sha: head }) : new Response(null, { status: 503 }),
  )
  const config = makeTestConfig({ github: { app: { id: '123', privateKey: 'fixture' } } })
  const { repo, channelId } = boundChannel(config)
  const checkout = vi.fn<NonNullable<ComposeOptions['checkout']>>(async () => ({
    commit: head,
    skills: {
      runnable: [
        {
          name: `skill-${head[0]}`,
          path: '.agents/skills/refine/SKILL.md',
          frontmatter: { name: 'refine', description: 'Refine', connectors: [], levels: [] },
        },
      ],
      errors: [],
    },
    githubTracker: true,
    adoption: '',
  }))
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const { runtimeFor } = await compose(
    config,
    recordingLogger().logger,
    {
      publisher: Object.assign(new FakeQuestionPublisher(), {
        addReaction: vi.fn(),
        publishInThread: vi.fn(),
      }),
      progress: recordingProgress().progress,
    },
    {
      checkout,
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'read-fixture' }),
      storage: () => ({ ports: sqlitePorts(db), dataDir: dirname(db.name) }),
      recovery: false,
    },
  )
  const { resolveMount } = captured.options!
  const first = { commit: sha('a'), skills: ['skill-a'] }
  expect(await resolveMount(repo)).toEqual(first)
  expect(await resolveMount(repo)).toEqual(first)
  expect(checkout).toHaveBeenCalledTimes(1)

  head = sha('b')
  const second = { commit: sha('b'), skills: ['skill-b'] }
  expect(await Promise.all([resolveMount(repo), resolveMount(repo)])).toEqual([second, second])
  const { skills } = runtimeFor(channelId)
  const catalogue = typeof skills === 'function' ? await skills() : skills
  expect(catalogue.runnable.map(s => s.name)).toEqual(['skill-b'])
  expect(checkout).toHaveBeenCalledTimes(2)

  reachable = false
  expect(await resolveMount(repo)).toEqual(second)
  expect(checkout).toHaveBeenCalledTimes(2)
})

it('resolves skill runtimes only for repository bindings', async () => {
  const { startCommands, UNBOUND } = await import('../skills.js')
  const config = makeTestConfig({
    channels: [
      { channelId: 'C1', repo: 'org/a', allowlist: [], admins: [] },
      { channelId: 'C2', allowlist: [], admins: [] },
    ],
  })
  const runtime: SkillRuntime = {
    skills: async () => ({ runnable: [], errors: [] }),
    executor: { run: async () => ({ status: 'completed', output: 'bound' }) },
  }
  const resolveRuntime = vi.fn(() => runtime)
  const db = openTestDb()
  try {
    const { commandsFor } = await startCommands(
      {
        config,
        ports: sqlitePorts(db),
        dataDir: dirname(db.name),
        publisher: new RecordingPublisher(),
        logger: recordingLogger().logger,
      },
      resolveRuntime,
    )
    if (!commandsFor) throw new Error('Expected routed commands')

    expect.soft(resolveRuntime.mock.calls).toEqual([['C1', 'org/a']])
    for (const channelId of ['C2', 'unknown']) {
      const { skills, executor } = commandsFor(channelId)
      const invocation = {
        channelId,
        repo: 'org/a',
        skill: 'x',
        input: '',
        grants: { connectors: [], levels: [] },
      }
      expect.soft(await skills()).toEqual(UNBOUND.skills)
      expect.soft(await executor.run(invocation)).toEqual(await UNBOUND.executor.run(invocation))
    }
  } finally {
    db.close()
  }
})
