import { generateKeyPairSync } from 'node:crypto'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  presentGitHubUnreachable,
  presentResumeConfirmed,
  presentStopConfirmed,
  presentUnauthorized,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { GitHubAppTokenProvider, type InstallationTokenProvider } from '@learnn/connectors'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { ManagedAgentsSandboxProvider } from '@learnn/execution'
import { jobKey, RealAnthropicClient } from '@learnn/session'
import { FakeSkillExecutor, scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, type AppConfig, type ChannelMessage } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { receiveEvent } from '@learnn/slack'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { createUpdateHandler } from '@learnn/telegram'
import { routeChat } from '../chat.js'
import { compose, type ComposeOptions } from '../compose.js'

const app = { id: '123', privateKey: 'fixture-private-key' }
const installUrl = 'https://github.com/apps/learnn-test/installations/new'
const repo = { owner: 'org', name: 'project' }
const threadTs = '1700000000.000100'
const binding = { repo: 'org/project', allowlist: ['U_HUMAN'], admins: [] }
const channels = {
  slack: { ...binding, channelId: 'C_FOO_TAG' },
  telegram: {
    ...binding,
    channelId: '-123',
    repo: 'org/telegram-project',
    allowlist: ['U_HUMAN', '7'],
  },
}

const { teamId } = makeChannelMessage()
const jobKeys = {
  slack: jobKey({ teamId, channelId: channels.slack.channelId, threadTs }),
  telegram: jobKey({ teamId, channelId: channels.telegram.channelId, threadTs }),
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
    commandAllowlist: ['U_HUMAN', '7'],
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
    for (const key of Object.values(jobKeys)) {
      expect.soft(core.jobControl.jobs.get(key)).toBeNull()
    }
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

it('R179-13 asks the member to resend when GitHub is unreachable, without starting a job', async () => {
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
      text: presentGitHubUnreachable(),
    },
  ])
  const text = run.publishers.slack.replies[0]?.text ?? ''
  expect(text).toMatch(/resend/i)
  expect(text).not.toMatch(/queued|resume/i)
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
  run.jobs.set(jobKeys.slack, { status: 'open', blocks: [], activeRunId: null, queuedInputs: [] })
  await run.deliver('slack', { text: 'stop' })
  await run.deliver('slack', { eventId: 'resume', text: 'resume' })

  expect(tokens.calls).toEqual([])
  expect(run.start).not.toHaveBeenCalled()
  expect(run.jobs.get(jobKeys.slack)?.blocks).toEqual([])
  expect(run.publishers.slack.replies.map(r => r.text)).toEqual([
    presentStopConfirmed(),
    presentResumeConfirmed(),
  ])
})

it('keeps an uncertain App refusal for redo claimed across redelivery', async () => {
  const tokens = new FakeInstallationTokenProvider({
    ok: false,
    reason: 'app-missing',
    cause: 'not-installed',
    installUrl,
  })
  const run = await wire(tokens)
  const publisher = run.publishers.slack
  const post = publisher.publishInThread.bind(publisher)
  publisher.publishInThread = async (...args) => {
    await post(...args)
    throw new Error('delivery response lost')
  }
  const redo = { eventId: 'refused-redo', text: 'redo: repeat the job' }
  await expect(run.deliver('slack', redo)).rejects.toThrow('delivery response lost')
  await run.deliver('slack', redo)

  run.assertNoJob()
  expect(tokens.calls).toEqual([repo])
  expect(publisher.replies.map(r => r.text)).toEqual([expect.stringContaining(installUrl)])
})

it.each(['slack', 'telegram'] as const)(
  'exposes only the unconfirmed App refusals on %s',
  async name => {
    const run = await wire(
      new FakeInstallationTokenProvider({
        ok: false,
        reason: 'app-missing',
        cause: 'not-installed',
        installUrl,
      }),
    )
    const uncertain = () => run.ports.collaboration.reads.uncertainRepositoryNotices()
    await run.deliver(name, { eventId: 'delivered' })
    expect(await uncertain()).toEqual({ available: true, value: [] })

    const publisher = run.publishers[name]
    const post = publisher.publishInThread.bind(publisher)
    publisher.publishInThread = async (...args) => {
      await post(...args)
      throw new Error('delivery response lost')
    }
    await expect(run.deliver(name, { eventId: 'lost' })).rejects.toThrow('delivery response lost')
    await run.deliver(name, { eventId: 'lost' })
    expect(await uncertain()).toEqual({
      available: true,
      value: [
        expect.objectContaining({
          channelId: channels[name].channelId,
          threadTs,
          eventId: 'lost',
        }),
      ],
    })
    expect(publisher.replies).toHaveLength(2)
    run.assertNoJob()
  },
)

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

it('R179-03 recovers a lost storage reply after acquiring the claim', async () => {
  const tokens = new FakeInstallationTokenProvider({
    ok: false,
    reason: 'app-missing',
    cause: 'not-installed',
    installUrl,
  })
  const run = await wire(tokens)
  const inputs = run.ports.collaboration.inputs
  const claim = inputs.claimRepositoryNotice.bind(inputs)
  let loseReply = true
  inputs.claimRepositoryNotice = async (...args) => {
    const result = await claim(...args)
    if (loseReply) {
      loseReply = false
      throw new Error('storage reply lost after commit')
    }
    return result
  }

  await expect(run.deliver('slack')).rejects.toThrow('storage reply lost after commit')
  await Promise.all([run.deliver('slack'), run.deliver('slack')])

  run.assertNoJob()
  expect(run.publishers.slack.replies.map(r => r.text)).toEqual([
    expect.stringContaining(installUrl),
  ])
})

it.each(['before post', 'after post'])(
  'R179-03 handles Socket Mode redelivery after interruption %s',
  async interruption => {
    const tokens = new FakeInstallationTokenProvider({
      ok: false,
      reason: 'app-missing',
      cause: 'not-installed',
      installUrl,
    })
    const run = await wire(tokens)
    const publisher = run.publishers.slack
    const post = publisher.publishInThread.bind(publisher)
    if (interruption === 'after post') {
      publisher.publishInThread = async (...args) => {
        await post(...args)
        throw new Error('channel reply lost')
      }
    }

    const deps = {
      rawEvents: run.ports.slack.rawEvents,
      botUserId: 'U_BOT',
      process: (event: ChannelMessage) =>
        run.core.dispatch(event, async () => {
          if (interruption === 'before post') throw new Error('interrupted before post')
        }),
      processDuplicate: (event: ChannelMessage) => {
        const retry = { ...event, repositoryNoticeOnly: true as const }
        return run.core.dispatch(retry)
      },
    }
    const event = {
      eventId: 'socket-mode-review-fixture',
      teamId: 'T1',
      channelId: channels.slack.channelId,
      userId: 'U_HUMAN',
      ts: threadTs,
      text: '<@U_BOT> edit the README',
    }

    await expect(receiveEvent(deps, event, async () => {})).rejects.toThrow()
    expect(publisher.replies).toHaveLength(interruption === 'before post' ? 0 : 1)
    await Promise.all([
      receiveEvent(deps, event, async () => {}),
      receiveEvent(deps, event, async () => {}),
    ])

    run.assertNoJob()
    expect(publisher.replies.map(r => r.text)).toEqual([expect.stringContaining(installUrl)])
  },
)

it.each(['slack', 'telegram'] as const)(
  'closes an uncertain %s refusal only on an admin declaration, without resending',
  async channel => {
    const tokens = new FakeInstallationTokenProvider({
      ok: false,
      reason: 'app-missing',
      cause: 'not-installed',
      installUrl,
    })
    let interrupted = false
    const run = await wire(tokens, { app }, () => {
      if (interrupted) return
      interrupted = true
      throw new Error('channel reply lost')
    })
    const { allowlist, reads } = run.ports.collaboration
    const { channelId } = channels[channel]
    await allowlist.add(channelId, 'U_ADMIN', 'admin')
    const uncertain = async () => {
      const list = await reads.uncertainRepositoryNotices()
      return list.available && list.value.map(n => n.eventId)
    }
    const replies = () => run.publishers[channel].replies.map(r => r.text)
    const refused = { eventId: 'refused' }
    const say = (eventId: string, userId: string, text: string) =>
      run.deliver(channel, { eventId, userId, text })
    await expect(run.deliver(channel, refused)).rejects.toThrow('channel reply lost')
    expect(await uncertain()).toEqual(['refused'])

    await say('member', 'U_HUMAN', 'close refusal: seen')
    expect(replies()).toEqual([presentUnauthorizedCommand()])
    await say('empty', 'U_ADMIN', 'close refusal:')
    expect(replies()[1]).toContain('close refusal: <')
    expect(await uncertain()).toEqual(['refused'])

    await say('admin', 'U_ADMIN', 'close refusal: reply missing, requester told in person')
    expect(await uncertain()).toEqual([])
    expect(replies()[2]).toMatch(/closed.*not resent/i)
    await say('again', 'U_ADMIN', 'close refusal: twice')
    expect(replies()[3]).toMatch(/no unconfirmed/i)

    await run.deliver(channel, refused)
    expect(replies()).toHaveLength(4)
    expect(replies().join()).not.toContain(installUrl)
    run.assertNoJob()
  },
)

it('R179-09 keeps an unaddressed Slack reply unaddressed through the FIFO', async () => {
  const tokens: InstallationTokenProvider = {
    token: vi.fn(async (_repo, use) =>
      use === 'issue-write'
        ? { ok: false, reason: 'app-missing', cause: 'permission-not-granted', installUrl }
        : { ok: true, value: 'read-fixture' },
    ),
  }
  const run = await wire(tokens)
  await run.deliver('slack', { text: 'skills', eventId: 'earlier-mention' })
  const raw = {
    eventId: 'plain-run-fixture',
    teamId: 'T1',
    channelId: channels.slack.channelId,
    userId: 'U_HUMAN',
    ts: '1700000000.000200',
    threadTs,
    text: 'run refine: #42',
  }
  expect(await run.core.hooks.isActiveThread({ ...raw, addressed: false })).toBe(true)
  await receiveEvent(
    {
      rawEvents: run.ports.slack.rawEvents,
      botUserId: 'U_BOT',
      process: event => {
        expect(event.addressed).toBe(false)
        return run.core.dispatch(event)
      },
    },
    raw,
    async () => {},
    'thread_reply',
  )

  expect.soft(vi.mocked(tokens.token).mock.calls.map(call => call[1])).not.toContain('issue-write')
  expect(run.executor.invocations).toHaveLength(1)
})

it.each([true, false])(
  'R179-09 keeps AC4 ahead of a manual stop when the write grant is missing=%s',
  async denied => {
    const tokens: InstallationTokenProvider = {
      token: async (_repo, use) =>
        use === 'issue-write' && denied
          ? { ok: false, reason: 'app-missing', cause: 'permission-not-granted', installUrl }
          : { ok: true, value: 'read-fixture' },
    }
    const run = await wire(tokens)
    run.jobs.set(jobKeys.slack, {
      status: 'open',
      blocks: ['manual_stop'],
      activeRunId: null,
      queuedInputs: [],
    })
    await run.deliver('slack', { text: 'run refine: #42' })

    expect.soft(run.start).not.toHaveBeenCalled()
    expect.soft(run.executor.invocations).toEqual([])
    expect.soft(run.jobs.get(jobKeys.slack)?.blocks).toEqual(['manual_stop'])
    const reply = run.publishers.slack.replies[0]?.text
    if (denied) {
      expect.soft(reply).toContain(installUrl)
      expect(reply).toMatch(/permission/i)
    } else {
      expect(reply).toContain('No skill was started')
    }
  },
)

function socketDelivery(run: Awaited<ReturnType<typeof wire>>) {
  return (eventId: string, ts: string, command: string) =>
    receiveEvent(
      {
        rawEvents: run.ports.slack.rawEvents,
        botUserId: 'U_BOT',
        process: event => run.core.dispatch(event),
        processDuplicate: event => run.core.dispatch({ ...event, repositoryNoticeOnly: true }),
      },
      {
        eventId,
        teamId: 'T1',
        channelId: channels.slack.channelId,
        userId: 'U_HUMAN',
        ts,
        threadTs,
        text: `<@U_BOT> ${command}`,
      },
      async () => {},
    )
}

function telegramDelivery(run: Awaited<ReturnType<typeof wire>>) {
  const handle = createUpdateHandler({
    bot: { botUserId: '99', botName: 'bot' },
    threads: run.ports.telegram.threads,
    process: run.core.dispatch,
    acknowledge: async () => {},
  })
  return (id: number, command: string) =>
    handle({
      update_id: id,
      message: {
        message_id: id,
        chat: { id: -123, is_forum: true },
        from: { id: 7 },
        message_thread_id: 10,
        text: `@bot ${command}`,
        entities: [{ type: 'mention', offset: 0, length: 4 }],
      },
    })
}

it.each(['slack', 'telegram'] as const)(
  'retries a confirmed-unsent FIFO refusal after a later queue read fails on %s',
  async channel => {
    const tokens: InstallationTokenProvider = {
      token: async (_repo, use) =>
        use === 'issue-write'
          ? { ok: false, reason: 'app-missing', cause: 'permission-not-granted', installUrl }
          : { ok: true, value: 'read-fixture' },
    }
    let attempts = 0
    const run = await wire(tokens, { app }, () => {
      if (attempts++ === 0)
        throw Object.assign(new Error('confirmed refusal unsent'), {
          posted: false,
          retryAt: Date.now(),
        })
    })
    const deliver =
      channel === 'slack'
        ? (id: number, command: string) =>
            socketDelivery(run)(String(id), `${threadTs}${id}`, command)
        : telegramDelivery(run)
    const older = () => deliver(41, 'run refine: #41')
    const { pendingInputs } = run.ports.collaboration
    const originalTake = pendingInputs.takeNext.bind(pendingInputs)
    const take = vi.spyOn(pendingInputs, 'takeNext')
    take.mockRejectedValueOnce(new Error('initial queue read failed'))
    await expect(older()).rejects.toThrow('initial queue read failed')

    const later = new Error('later queue read failed')
    take.mockImplementationOnce(originalTake).mockRejectedValueOnce(later)
    const failure = await deliver(42, 'skills').catch((error: unknown) => error)
    const replies = run.publishers[channel].replies
    const expected = [
      {
        channelId: channels[channel].channelId,
        threadTs: channel === 'slack' ? threadTs : '10',
        text: expect.stringContaining(installUrl),
      },
    ]
    run.assertNoJob()
    expect(replies).toEqual(expected)
    expect(failure).toMatchObject({ errors: [later] })
    await Promise.all([older(), older()])
    expect(replies).toEqual(expected)
    expect(attempts).toBe(2)
    run.assertNoJob()
  },
)

it.each(['available', 'missing', 'multiple', 'without timer'])(
  'R179-10 retries the original FIFO refusal only (%s)',
  async scenario => {
    const tokens: InstallationTokenProvider = {
      token: async (_repo, use) =>
        use === 'issue-write'
          ? { ok: false, reason: 'app-missing', cause: 'permission-not-granted', installUrl }
          : { ok: true, value: 'read-fixture' },
    }
    const ids = scenario === 'multiple' ? ['41', '42'] : ['41']
    let attempts = 0
    const run = await wire(tokens, { app }, () => {
      if (attempts++ < ids.length)
        throw Object.assign(new Error('confirmed refusal unsent'), {
          posted: false,
          ...(scenario !== 'without timer' && { retryAt: Date.now() }),
        })
    })
    const { inputs, pendingInputs } = run.ports.collaboration
    const originalClaim = inputs.claimRepositoryNotice.bind(inputs)
    const claim = vi.spyOn(inputs, 'claimRepositoryNotice')
    if (scenario === 'missing')
      claim.mockImplementationOnce(originalClaim).mockResolvedValueOnce(undefined)
    const defer = vi.spyOn(run.ports.slack.rawEvents, 'deferRefusal')
    const receive = socketDelivery(run)
    const older = (id: string) => receive(id, `1700000000.000${id}`, `run refine: #${id}`)
    const takeNext = vi.spyOn(pendingInputs, 'takeNext')
    for (const id of ids) {
      takeNext.mockRejectedValueOnce(new Error('temporary queue read failure'))
      await expect(older(id)).rejects.toThrow('temporary queue read failure')
    }

    const list = () => receive('list', '1700000000.000500', 'skills')
    if (scenario === 'without timer')
      await expect(list()).rejects.toThrow('confirmed refusal unsent')
    else await list()
    const replies = () => run.publishers.slack.replies.map(r => r.text)
    const denials = () => replies().filter(text => text.includes(installUrl))
    expect.soft(replies()).not.toContain(presentUnauthorized())
    expect.soft(replies()).toContainEqual(expect.stringContaining('refine'))
    expect
      .soft(denials())
      .toHaveLength(scenario === 'missing' || scenario === 'without timer' ? 0 : ids.length)
    expect.soft(defer).not.toHaveBeenCalled()
    const retried = claim.mock.calls.slice(ids.length).map(([event]) => event.eventId)
    expect.soft(retried.sort()).toEqual(scenario === 'without timer' ? [] : ids)

    await Promise.all([list(), ...ids.map(older)])
    expect.soft(replies()).not.toContain(presentUnauthorized())
    expect(denials()).toHaveLength(ids.length)
    run.assertNoJob()
  },
)
