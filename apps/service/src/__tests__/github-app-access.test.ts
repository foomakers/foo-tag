import { generateKeyPairSync } from 'node:crypto'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  presentConnectorNotice,
  presentResumeConfirmed,
  presentStopConfirmed,
  presentUnauthorized,
} from '@learnn/collaboration'
import { GitHubAppTokenProvider, type InstallationTokenProvider } from '@learnn/connectors'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { ManagedAgentsSandboxProvider } from '@learnn/execution'
import { RealAnthropicClient } from '@learnn/session'
import { FakeSkillExecutor, scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, type AppConfig } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose, type ComposeOptions } from '../compose.js'

const app = { id: '123', privateKey: 'fixture-private-key' }
const installUrl = 'https://github.com/apps/learnn-test/installations/new'
const repo = { owner: 'org', name: 'project' }
const threadTs = '1700000000.000100'
const binding = { repo: 'org/project', allowlist: ['U_HUMAN'], admins: [] }
const channels = {
  slack: { ...binding, channelId: 'C_LEARNN_TAG' },
  telegram: { ...binding, channelId: '-123', repo: 'org/telegram-project' },
}

const refinementCatalog = {
  runnable: [
    {
      name: 'refine',
      path: '.agents/skills/refine/SKILL.md',
      frontmatter: {
        name: 'refine',
        description: 'Refine an issue',
        connectors: ['github'],
        levels: ['read', 'write'],
      },
    },
  ],
  errors: [],
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function wire(
  githubTokens: InstallationTokenProvider,
  github: AppConfig['github'] = { app },
  beforePublish?: () => void,
  checkout?: ComposeOptions['checkout'],
) {
  const db = openTestDb()
  const ports = sqlitePorts(db)
  onTestFinished(() => {
    db.close()
  })
  vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', undefined)
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent_test')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env_test')
  const coordinator = scriptCoordinator({
    verdict: { verdict: 'needs-sandbox', confidence: 'high' },
  })
  vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
    coordinator.complete.bind(coordinator),
  )
  const start = vi
    .spyOn(ManagedAgentsSandboxProvider.prototype, 'startJob')
    .mockRejectedValue(new Error('fixture sandbox startup refused'))
  const publishers = {
    slack: new FakeConversationPublisher(),
    telegram: new FakeConversationPublisher(),
  }
  const client = (name: keyof typeof channels) => {
    const publisher = publishers[name]
    return {
      publisher: Object.assign(new FakeQuestionPublisher(), {
        addReaction: publisher.addReaction.bind(publisher),
        publishInThread: async (...args: Parameters<typeof publisher.publishInThread>) => {
          beforePublish?.()
          await publisher.publishInThread(...args)
        },
      }),
      progress: recordingProgress().progress,
    }
  }
  const config = makeTestConfig({
    github,
    channels: Object.values(channels),
    commandAllowlist: ['U_HUMAN'],
  })
  const executor = new FakeSkillExecutor()
  const runSkill = vi.spyOn(executor, 'run')
  const core = await compose(
    config,
    createLogger('silent'),
    routeChat({
      slack: client('slack'),
      telegram: client('telegram'),
    }),
    {
      githubTokens,
      storage: () => ({ ports, dataDir: '/tmp' }),
      ...(checkout && { checkout }),
      runtime: checkout
        ? (_id, base) => ({ ...base, executor })
        : {
            skills: refinementCatalog,
            executor,
          },
      recovery: false,
    },
  )
  const deliver = (
    clientName: keyof typeof channels,
    event: Parameters<typeof makeChannelMessage>[0] = {},
    acknowledge?: () => Promise<void>,
  ) =>
    core.dispatch(
      makeChannelMessage({
        channelId: channels[clientName].channelId,
        threadTs,
        addressed: true,
        text: 'edit the README',
        ...event,
      }),
      acknowledge,
    )
  const assertNoJob = () => {
    expect.soft(start).not.toHaveBeenCalled()
    expect.soft(runSkill).not.toHaveBeenCalled()
    expect.soft(core.jobControl.jobs.get(threadTs)).toBeNull()
    expect.soft(db.prepare('SELECT type FROM operations').all()).toEqual([])
  }
  return {
    core,
    ports,
    deliver,
    publishers,
    start,
    executor,
    jobs: core.jobControl.jobs,
    assertNoJob,
  }
}

it.each([
  ['not-installed', 'slack', /not installed/i],
  ['suspended', 'telegram', /suspended/i],
  ['permission-not-granted', 'slack', /permission/i],
] as const)(
  'explains %s in the %s member thread without starting a job',
  async (cause, channel, explanation) => {
    const tokens = new FakeInstallationTokenProvider({
      ok: false,
      reason: 'app-missing',
      cause,
      installUrl,
    })
    const run = await wire(tokens)
    await run.deliver(channel)

    run.assertNoJob()
    const binding = channels[channel]
    expect.soft(tokens.calls).toEqual([{ owner: 'org', name: binding.repo.split('/')[1] }])
    const replies = run.publishers[channel].replies
    expect
      .soft(replies)
      .toEqual([
        { channelId: binding.channelId, threadTs, text: expect.stringMatching(explanation) },
      ])
    expect(replies[0]?.text ?? '').toContain(installUrl)
  },
)

it('reuses the #41 unavailable reply without starting a job', async () => {
  const tokens = new FakeInstallationTokenProvider({
    ok: false,
    reason: 'unavailable',
    detail: 'fixture-private-key',
  })
  const run = await wire(tokens)
  await run.deliver('slack')

  run.assertNoJob()
  expect.soft(tokens.calls).toEqual([repo])
  expect(run.publishers.slack.replies).toEqual([
    {
      channelId: channels.slack.channelId,
      threadTs,
      text: presentConnectorNotice({
        connector: 'github',
        event: 'unavailable',
        reason: 'transient-timeout',
      }),
    },
  ])
})

it('rechecks installation after a successful read grant was cached', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const credentials = { ...app, privateKey }
  let installed = true
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    switch (new URL(String(input)).pathname) {
      case '/repos/org/project/installation':
        return installed ? Response.json({ id: 17 }) : Response.json({}, { status: 404 })
      case '/app/installations/17/access_tokens':
        return Response.json(
          {
            token: 'cached-read',
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: { contents: 'read', issues: 'read' },
          },
          { status: 201 },
        )
      case '/app':
        return Response.json({ slug: 'learnn-test' })
      default:
        return Response.json({}, { status: 404 })
    }
  })
  const tokens = new GitHubAppTokenProvider({ ...credentials, fetch })
  expect(await tokens.token(repo, 'read')).toEqual({ ok: true, value: 'cached-read' })
  const run = await wire(tokens, { app: credentials })
  installed = false
  fetch.mockClear()
  await run.deliver('slack')

  run.assertNoJob()
  expect
    .soft(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname))
    .toContain('/repos/org/project/installation')
  expect(run.publishers.slack.replies).toEqual([
    {
      channelId: channels.slack.channelId,
      threadTs,
      text: expect.stringMatching(/not installed/i),
    },
  ])
  expect(run.publishers.slack.replies[0]?.text).toContain(installUrl)
})

it('starts the usual sandbox path without preflighting legacy mode', async () => {
  const tokens = new FakeInstallationTokenProvider('unavailable')
  const run = await wire(tokens, { token: 'legacy-read' })
  await run.deliver('slack')

  expect(tokens.calls).toEqual([])
  expect(run.start).toHaveBeenCalledOnce()
})

it('does not disclose App access to a non-member', async () => {
  const tokens = new FakeInstallationTokenProvider('unavailable')
  const run = await wire(tokens)
  await run.deliver('slack', { userId: 'U_OTHER' })

  run.assertNoJob()
  expect(tokens.calls).toEqual([])
  expect(run.publishers.slack.replies).toEqual([
    { channelId: channels.slack.channelId, threadTs, text: presentUnauthorized() },
  ])
})

it('preserves stop and resume while App access is unavailable', async () => {
  const tokens = new FakeInstallationTokenProvider('unavailable')
  const run = await wire(tokens)
  run.jobs.set(threadTs, { status: 'open', blocks: [], activeRunId: null, queuedInputs: [] })
  await run.deliver('slack', { text: 'stop' })
  await run.deliver('slack', { eventId: 'resume', text: 'resume' })

  expect(tokens.calls).toEqual([])
  expect(run.start).not.toHaveBeenCalled()
  expect(run.jobs.get(threadTs)?.blocks).toEqual([])
  expect(run.publishers.slack.replies.map(r => r.text)).toEqual([
    presentStopConfirmed(),
    presentResumeConfirmed(),
  ])
})

it('R179-02 refuses GitHub refinement when the real provider grants reads only', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const permissions = { contents: 'read', issues: 'read' }
  const credentials = { ...app, privateKey }
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    switch (new URL(String(input)).pathname) {
      case '/repos/org/project/installation':
        return Response.json({ id: 17, permissions })
      case '/app/installations/17/access_tokens':
        return Response.json({
          token: 'fixture-read',
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
          permissions,
        })
      case '/app':
        return Response.json({ slug: 'learnn-test' })
      default:
        return Response.json({}, { status: 404 })
    }
  })
  const tokens = new GitHubAppTokenProvider({ ...credentials, fetch })
  const run = await wire(tokens, { app: credentials })
  await run.deliver('slack', { text: 'run refine: #42' })
  run.assertNoJob()
  expect(run.publishers.slack.replies[0]?.text).toMatch(/permission/i)
  expect(run.publishers.slack.replies[0]?.text).toContain(installUrl)
})

it.each(['confirmed rejection', 'interrupted before post'])(
  'R179-03 delivers the original denial once after %s',
  async failure => {
    let denied = true
    let attempt = 0
    const tokens: InstallationTokenProvider = {
      token: async () =>
        denied
          ? { ok: false, reason: 'app-missing', cause: 'not-installed', installUrl }
          : { ok: true, value: 'recovered-read' },
    }
    const beforePublish = () => {
      if (failure === 'confirmed rejection' && attempt++ === 0)
        throw Object.assign(new Error('confirmed unsent'), { posted: false })
    }
    const run = await wire(tokens, { app }, beforePublish)
    const acknowledge =
      failure === 'interrupted before post'
        ? async () => {
            throw new Error('interrupted before post')
          }
        : undefined
    await expect(run.deliver('slack', {}, acknowledge)).rejects.toThrow()
    expect(run.publishers.slack.replies).toEqual([])

    denied = false
    const retryRefusal = failure === 'confirmed rejection'
    await Promise.all([
      run.deliver('slack', { retryRefusal }),
      run.deliver('slack', { retryRefusal }),
    ])
    await run.deliver('slack')
    run.assertNoJob()
    expect(run.publishers.slack.replies.map(r => r.text)).toEqual([
      expect.stringContaining(installUrl),
    ])
  },
)

it('R179-02 refuses the resolved refinement after checkout recovers', async () => {
  const tokens: InstallationTokenProvider = {
    token: async (_repo, use) =>
      use === 'issue-write'
        ? { ok: false, reason: 'app-missing', cause: 'permission-not-granted', installUrl }
        : { ok: true, value: 'read-fixture' },
  }
  let checkouts = 0
  const run = await wire(tokens, { app }, undefined, async () => {
    if (++checkouts === 1) throw new Error('temporary snapshot failure')
    return {
      commit: 'a'.repeat(40),
      skills: refinementCatalog,
      githubTracker: true,
      adoption: '',
    }
  })

  await run.deliver('slack', { text: 'run refine: #42' })

  run.assertNoJob()
  expect.soft(checkouts).toBe(2)
  expect(run.publishers.slack.replies[0]?.text).toContain(installUrl)
})
