import { saveGitHubApp, removeGitHubApp } from '@learnn/connectors'
import { appKey, FakeGitHubApp } from '@learnn/connectors/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { cachedSecrets, type AppConfig } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  InMemorySecrets,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { routedBacklogApi } from '../backlog-selection.js'
import { compose } from '../compose.js'
import { cloneUrlFor } from '../github-access.js'
import { consoleGitHub } from '../github-source.js'
import { managedAgentsSdk } from '../sandbox.js'

const REPO = 'officina-demo/catalogo'
const repo = { owner: 'officina-demo', name: 'catalogo' }
const issue = `/repos/${REPO}/issues/42`
const first = appKey()
const second = appKey()
const anthropic = 'https://api.anthropic.com/'
const sha = (c: string) => c.repeat(40)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

/** GitHub answering reads, one open issue and its update, and Anthropic opening sessions. */
function network() {
  const github = new FakeGitHubApp([
    { id: '81042', name: 'Atlante Demo', slug: 'atlante-demo', keys: { first, second } },
  ])
  github.repositories[REPO] = 'installed'
  const issueOf = (body: string) => ({
    number: 42,
    state: 'open',
    html_url: `https://github.com/${REPO}/issues/42`,
    body,
  })
  github.answer = async request => {
    const { pathname } = new URL(request.url)
    if (pathname.endsWith('/issues')) return Response.json([])
    if (pathname !== issue) return Response.json({ sha: sha('a') })
    const { body } = request.method === 'PATCH' ? await request.json() : { body: 'old' }
    return Response.json(issueOf(body))
  }
  const mounts: (string | undefined)[] = []
  const redirects: (RequestRedirect | undefined)[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    if (String(input).startsWith(anthropic)) {
      mounts.push(JSON.parse(String(init?.body)).resources[0].authorization_token)
      return Response.json({ id: 'session' })
    }
    redirects.push(init?.redirect)
    return github.fetch(input, init)
  })
  return { github, mounts, redirects }
}

/** A warm worker started in `github` mode, and the console beside it. */
async function setup(github: AppConfig['github']) {
  vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env')
  vi.stubEnv('ANTHROPIC_GITHUB_READ_TOKEN', undefined)
  vi.stubEnv('GITHUB_ISSUES_WRITE_TOKEN', undefined)
  const net = network()
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const channel = { channelId: 'C1', repo: REPO, allowlist: ['U_HUMAN'], admins: [] }
  const config = makeTestConfig({ github, channels: [channel], commandAllowlist: ['U_HUMAN'] })
  const secrets = new InMemorySecrets()
  const { logger } = recordingLogger()
  const console_ = { config: ports.config, secrets, logger }
  const source = consoleGitHub(config, ports.config, cachedSecrets(secrets))
  const publisher = new FakeConversationPublisher()
  const core = await compose(
    config,
    logger,
    {
      publisher: Object.assign(new FakeQuestionPublisher(), {
        addReaction: publisher.addReaction.bind(publisher),
        publishInThread: publisher.publishInThread.bind(publisher),
      }),
      progress: recordingProgress().progress,
    },
    {
      githubTokens: source,
      storage: () => ({ ports, dataDir: '/tmp' }),
      recovery: false,
      checkout: async () => ({
        commit: sha('a'),
        skills: { runnable: [], errors: [] },
        githubTracker: true,
        adoption: '## Project Management\n\nGitHub Projects is adopted for project management.',
      }),
    },
  )
  let n = 0
  return {
    ...net,
    config,
    source,
    secrets,
    save: async (key = first) =>
      expect(
        await saveGitHubApp(console_, 'g-1', { appId: '81042', privateKey: key.privateKey }),
      ).toEqual({ status: 'saved' }),
    remove: () => removeGitHubApp(console_, 'g-1'),
    /** The reply to `skills`, which needs repository access first. */
    ask: async () => {
      publisher.replies.length = 0
      const event = { channelId: 'C1', text: 'skills', addressed: true, eventId: `E${++n}` }
      await core.dispatch(makeChannelMessage(event), async () => {})
      return publisher.replies.at(-1)?.text ?? ''
    },
    /** Publishes a refined issue; returns the credentials its update carried. */
    refine: async () => {
      const runId = `run-${++n}`
      const ctx = { channelId: 'C1', threadTs: '1.1', teamId: 'T1', repo: REPO }
      const invocation = {
        channelId: 'C1',
        repo: REPO,
        skill: 'refine',
        input: '#42',
        grants: { connectors: ['github'], levels: ['read', 'write'] },
      }
      const output = JSON.stringify({ summary: 'Refined', refinedBody: `new body ${n}` })
      const before = net.github.reads.length
      const { publishSkill } = core.runtimeFor('C1')
      await publishSkill?.(ctx as never, invocation as never, runId, output)
      return net.github.reads
        .slice(before)
        .filter(r => r.path === issue)
        .map(r => auth(r.auth))
    },
  }
}
const auth = (header: string | null) => header?.replace(/_\d+$/, '') ?? null
const FIRST = 'Bearer ghs_81042_first'
const SECOND = 'Bearer ghs_81042_second'

describe('a warm worker started without an App', () => {
  it('checks access only while the console has one (AC4, AC5)', async () => {
    const { ask, save, remove, github } = await setup({ token: 'legacy-read' })
    github.repositories[REPO] = 'not-installed'
    await ask()
    expect(github.calls).toEqual([])
    await save()
    expect(await ask()).toContain('https://github.com/apps/atlante-demo/installations/new')
    github.repositories[REPO] = 'installed'
    expect(await ask()).not.toContain('atlante-demo')
    github.repositories[REPO] = 'not-installed'
    await remove()
    github.calls.length = 0
    expect(await ask()).not.toContain('atlante-demo')
    expect(github.calls).toEqual([])
  })

  it('refuses new work while the active key cannot be read, legacy token or not', async () => {
    const { ask, save, secrets, github } = await setup({ token: 'legacy-read' })
    await save()
    secrets.failing = true
    github.reads.length = 0
    expect(await ask()).toMatch(/resend/i)
    expect(github.reads).toEqual([])
  })

  it('reads the backlog with the credentials in force and follows redirects only as before', async () => {
    const { config, source, save, remove, secrets, github, redirects } = await setup({
      token: 'legacy-read',
    })
    const api = routedBacklogApi(config, undefined, source)
    const read = async () => {
      redirects.length = 0
      const { ok } = await api.listIssues(repo)
      return ok ? [auth(github.reads.at(-1)?.auth ?? null), redirects.at(-1)] : 'closed'
    }
    expect(await read()).toEqual(['Bearer legacy-read', undefined])
    await save()
    expect(await read()).toEqual([FIRST, 'error'])
    await save(second)
    expect(await read()).toEqual([SECOND, 'error'])
    await remove()
    expect(await read()).toEqual(['Bearer legacy-read', undefined])
    await save()
    secrets.failing = true
    const reads = github.reads.length
    expect(await read()).toBe('closed')
    expect(github.reads).toHaveLength(reads)
  })

  it('clones and mounts with the credentials in force, never anonymously under an App', async () => {
    const { config, source, save, remove, mounts } = await setup({})
    const clone = cloneUrlFor(config, source)
    const sdk = managedAgentsSdk(config, undefined, source)
    const mount = async () => {
      await sdk.openSession({
        agent: { prompt: 'run', skills: [] },
        environment: { repo: REPO, commit: sha('a') },
      })
      return mounts.at(-1)?.replace(/_\d+$/, '')
    }
    const plain = `https://github.com/${REPO}.git`
    expect([await clone(REPO), await mount()]).toEqual([plain, undefined])
    await save()
    expect(await clone(REPO)).toMatch(/^https:\/\/x-access-token:ghs_81042_first_\d+@/)
    expect(await mount()).toBe('ghs_81042_first')
    await remove()
    expect([await clone(REPO), await mount()]).toEqual([plain, undefined])
  })

  it('neither clones nor mounts while the active key cannot be read', async () => {
    const { config, source, save, secrets, mounts } = await setup({})
    await save()
    secrets.failing = true
    await expect(cloneUrlFor(config, source)(REPO)).rejects.toThrow('unavailable')
    const session = {
      agent: { prompt: 'run', skills: [] },
      environment: { repo: REPO, commit: sha('a') },
    }
    await expect(managedAgentsSdk(config, undefined, source).openSession(session)).rejects.toThrow()
    expect(mounts).toEqual([])
  })

  it('writes a refined issue with the credentials in force when the run ends', async () => {
    const { refine, save, remove } = await setup({ issueWriteToken: 'legacy-write' })
    expect(await refine()).toEqual(['Bearer legacy-write', 'Bearer legacy-write'])
    await save()
    expect(await refine()).toEqual([FIRST, FIRST])
    await save(second)
    expect(await refine()).toEqual([SECOND, SECOND])
    await remove()
    expect(await refine()).toEqual(['Bearer legacy-write', 'Bearer legacy-write'])
  })
})
