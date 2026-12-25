import { describe, expect, it } from 'vitest'
import { channelRepositories, REPOSITORY_ACTION } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { createLogger, type ChannelMessage, type ThreadSettings } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import {
  handleMention,
  type BacklogTracker,
  type MentionPipelineDeps,
  type RepositoryDeps,
} from '../pipeline.js'
import { PROPOSE_REPOSITORY } from '../repository-proposal.js'
import { FakeToolClient } from '../test-utils/index.js'

const channelId = 'C_MANY'
const threadTs = '9.0'
const thread = { teamId: 'T1', channelId, threadTs }
const codeWork = { verdict: 'needs-sandbox', confidence: 'high' }
const both = ['org/web', 'org/api']

class RecordingSandbox extends InMemoryFakeSandboxProvider {
  readonly repos: string[] = []
  override async startJob(request: Parameters<InMemoryFakeSandboxProvider['startJob']>[0]) {
    this.repos.push(request.repo)
    const job = await super.startJob(request)
    void this.stop(job.jobId)
    return job
  }
}

interface Options {
  repos?: string[]
  defaultRepo?: string
  saved?: ThreadSettings
  suggests?: string
  denied?: Record<string, string>
  trackers?: Record<string, BacklogTracker>
}

async function setup(o: Options = {}) {
  const { collaboration, config: channels } = openSqliteStorage().ports
  const { threadSettings: threads, inputs } = collaboration
  const allow = (repos: string[], defaultRepo?: string) =>
    channels.putChannelDefaults({ channelId, repos, ...(defaultRepo && { defaultRepo }) })
  await allow(o.repos ?? both, o.defaultRepo)
  if (o.saved) await threads.setThreadSettings(thread, o.saved)

  const anthropic = new FakeToolClient(
    codeWork,
    o.suggests ? [{ name: PROPOSE_REPOSITORY, input: { repo: o.suggests } }] : [],
  )
  const publisher = new FakeConversationPublisher()
  const provider = new RecordingSandbox()
  const backlog = new FakeGitHubBacklogApi({ issues: [] })
  const asked: Parameters<RepositoryDeps['ask']>[0][] = []
  const held: { repo: string; resume: (t: BacklogTracker) => Promise<void> }[] = []
  const reads: (BacklogTracker | undefined)[] = []
  const binding = { channelId, allowlist: [], admins: [] }
  const logger = createLogger('silent')
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig({ channels: [binding], linear: { teamKey: 'ENG' } })),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    inputs,
    anthropic,
    publisher,
    logger,
    backlog: (_, tracker) => (reads.push(tracker), backlog),
    sandbox: {
      provider,
      progress: { open: async () => 'progress', update: async () => {} },
      logger,
    },
    repositoryAccess: async ({ owner, name }) => o.denied?.[`${owner}/${name}`],
    repositories: {
      ofChannel: async id => channelRepositories(binding, await channels.getChannelDefaults(id)),
      threads,
      ask: async question => void asked.push(question),
      trackerOf: async ({ repo }, resume) => {
        const known = o.trackers?.[repo]
        if (!known) held.push({ repo, resume })
        return known
      },
    },
  }
  let sequence = 0
  const say = (text: string, over: Partial<ChannelMessage> = {}) => {
    const n = ++sequence
    return handleMention(
      deps,
      makeChannelMessage({
        ...{ channelId, threadTs, text, addressed: true },
        eventId: `Ev-${n}`,
        ts: `9.${String(n).padStart(6, '0')}`,
        ...over,
      }),
    )
  }
  const texts = () => publisher.replies.map(r => r.text)
  const saved = () => threads.getThreadSettings(thread)
  return {
    ...{ say, texts, saved, allow, asked, held, reads, threads },
    ...{ started: provider.repos, model: anthropic, backlog },
  }
}

describe('a repository named in the thread (AC1)', () => {
  it('only named: used and confirmed, without a model call', async () => {
    const run = await setup()
    await run.say('use org/api')
    expect(await run.saved()).toEqual({ repo: 'org/api' })
    expect(run.texts()).toEqual([expect.stringContaining('`org/api`')])
    expect(run.model.prompts).toEqual([])
    expect(run.started).toEqual([])
  })

  it('named with code work: confirmed, started there and locked', async () => {
    const run = await setup({ defaultRepo: 'org/web' })
    await run.say('fix the login in org/api')
    expect(run.texts()[0]).toContain('`org/api`')
    expect(run.started).toEqual(['org/api'])
    expect(await run.saved()).toEqual({ repo: 'org/api', repoLocked: true })
  })

  it('the thread keeps it, and is not told again', async () => {
    const run = await setup({ saved: { repo: 'org/api' } })
    await run.say('fix the login')
    expect(run.started).toEqual(['org/api'])
    expect(run.texts().join()).not.toContain('This thread uses')
  })

  it('named again: worked on without another confirmation', async () => {
    const run = await setup()
    await run.say('list open issues in org/api')
    await run.say('list the closed issues of the api')
    await run.say('list the closed issues of org/api')
    expect(run.held).toHaveLength(3)
    expect(run.texts()).toEqual(['This thread uses `org/api`.'])
  })

  it('only named again: still answered, without a model call', async () => {
    const run = await setup({ saved: { repo: 'org/api' } })
    await run.say('use org/api')
    expect(run.texts()).toEqual(['This thread uses `org/api`.'])
    expect(run.model.prompts).toEqual([])
  })

  it('a reply not addressed to the bot selects nothing', async () => {
    const run = await setup({ defaultRepo: 'org/web' })
    await run.say('fix org/api', { addressed: false })
    expect(run.started).toEqual(['org/web'])
  })
})

describe('the channel default (AC2)', () => {
  it('is announced and used for code work', async () => {
    const run = await setup({ defaultRepo: 'org/web' })
    await run.say('fix the login')
    expect(run.texts()[0]).toMatch(/`org\/web`.*default/)
    expect(run.started).toEqual(['org/web'])
    expect(await run.saved()).toEqual({ repo: 'org/web', repoLocked: true })
  })

  it('is skipped by a thread set to no repository (AC6)', async () => {
    const run = await setup({ defaultRepo: 'org/web', saved: { repo: '' } })
    await run.say('fix the login')
    expect(run.started).toEqual([])
    expect(run.texts()).toEqual([expect.stringMatching(/`org\/web`, `org\/api`/)])
  })
})

describe('nothing named and no default (AC3)', () => {
  it('asks the requester to confirm the suggested one and waits', async () => {
    const run = await setup({ suggests: 'org/api' })
    await run.say('fix the login')
    expect(run.asked).toMatchObject([
      {
        ...thread,
        action: `${REPOSITORY_ACTION}:9.000001`,
        jobId: 'org/api',
        requesterId: 'U_HUMAN',
      },
    ])
    expect(run.started).toEqual([])
    expect(await run.saved()).toEqual({})
  })

  it.each([undefined, 'org/secret'])('suggested %s: asks which, listing the allowed', async s => {
    const run = await setup(s ? { suggests: s } : {})
    await run.say('fix the login')
    expect(run.asked).toEqual([])
    expect(run.texts()).toEqual([expect.stringMatching(/which.*`org\/web`, `org\/api`/i)])
    expect(run.started).toEqual([])
  })
})

describe('refusals (AC4)', () => {
  const denied = { 'org/api': 'Install the App at https://github.com/apps/x/installations/new' }

  it.each([
    ['not allowed', 'fix the login in org/secret', {}, /`org\/secret` is not an allowed/],
    ['without the App', 'fix the login in org/api', { denied }, /Install the App/],
    [
      'ambiguous',
      'fix the login in web',
      { repos: ['org/web', 'acme/web'] },
      /`org\/web`, `acme\/web`/,
    ],
  ])('%s: refused with the fix, nothing set or started', async (_, text, options, expected) => {
    const run = await setup({ ...options })
    await run.say(text)
    expect(run.texts()).toEqual([expect.stringMatching(expected)])
    expect(await run.saved()).toEqual({})
    expect(run.started).toEqual([])
    expect(run.model.prompts).toEqual([])
  })

  it('another one once the sandbox exists: a new thread is needed', async () => {
    const run = await setup()
    await run.threads.lockRepository(thread, 'org/web')
    await run.say('fix the login in org/api')
    expect(run.texts()).toEqual([expect.stringMatching(/`org\/web`.*new thread/s)])
    expect(run.started).toEqual([])
  })

  it('the locked one, once removed from the channel, starts no new work', async () => {
    const run = await setup({ repos: ['org/api'] })
    await run.threads.lockRepository(thread, 'org/web')
    await run.say('fix the login')
    expect(run.texts()).toEqual([expect.stringMatching(/`org\/web` is not an allowed/)])
    expect(run.started).toEqual([])
  })
})

describe('an unknown `x/y` that may be a repository', () => {
  const text = 'work on feature/login and add tests'

  it.each([
    ['the default', { defaultRepo: 'org/web' }],
    ['the thread choice', { saved: { repo: 'org/web' } }],
  ])('asks before using %s; naming the repository then starts', async (_, options) => {
    const run = await setup(options)
    await run.say(text)
    expect(run.asked).toMatchObject([
      {
        ...thread,
        action: `${REPOSITORY_ACTION}:9.000001`,
        jobId: 'org/web',
        requesterId: 'U_HUMAN',
        prompt: expect.stringContaining('`feature/login`'),
      },
    ])
    expect(run.texts()).toEqual([])
    expect(run.started).toEqual([])
    expect(run.model.prompts).toEqual([])
    await run.say(`${text} in org/web`)
    expect(run.asked).toHaveLength(1)
    expect(run.started).toEqual(['org/web'])
  })

  it('confirmed: starts without asking again', async () => {
    const run = await setup({ saved: { repo: 'org/web' } })
    await run.say(text, { repositoryConfirmed: true })
    expect(run.asked).toEqual([])
    expect(run.started).toEqual(['org/web'])
  })

  it('confirmed, then edited: another repository is still refused, a new choice still asked', async () => {
    const run = await setup({ saved: { repo: 'org/web' } })
    await run.say('fix the login in org/secret', { repositoryConfirmed: true })
    expect(run.texts()).toEqual([expect.stringMatching(/`org\/secret` is not an allowed/)])
    await run.say('work on feature/login of the api', { repositoryConfirmed: true })
    expect(run.asked).toMatchObject([{ jobId: 'org/api' }])
    expect(run.started).toEqual([])
  })

  it('nobody to ask: refused', async () => {
    const run = await setup({ defaultRepo: 'org/web' })
    await run.say(text, { userId: undefined })
    expect(run.texts()).toEqual([expect.stringMatching(/`feature\/login` is not an allowed/)])
    expect(run.asked).toEqual([])
    expect(run.started).toEqual([])
  })

  it('is ordinary text once the sandbox exists', async () => {
    const run = await setup()
    await run.threads.lockRepository(thread, 'org/web')
    await run.say(text)
    expect(run.asked).toEqual([])
    expect(run.started).toEqual(['org/web'])
  })
})

it('a changed list applies to the next message, without restart (AC5)', async () => {
  const run = await setup({ repos: ['org/web'], defaultRepo: 'org/web' })
  await run.say('use org/api')
  expect(run.texts().at(-1)).toMatch(/not an allowed/)
  await run.allow(both)
  await run.say('use org/api')
  expect(await run.saved()).toEqual({ repo: 'org/api' })
  await run.allow([])
  await run.say('fix the login')
  expect(run.texts().at(-1)).toMatch(/configure a repository/i)
  expect(run.started).toEqual([])
})

describe('backlog operations follow the repository tracker (AC8)', () => {
  const linear: BacklogTracker = { id: 'linear', teamKey: 'ENG' }

  it('two repositories of one channel read their own trackers', async () => {
    const run = await setup({ trackers: { 'org/web': { id: 'github' }, 'org/api': linear } })
    await run.say('list open issues in org/web')
    await run.say('what is ENG-7 in org/api?')
    expect(run.reads).toEqual([{ id: 'github' }, linear])
    expect(run.backlog.listCalls).toMatchObject([{ repo: { owner: 'org', name: 'web' } }])
    expect(run.backlog.getCalls).toEqual([
      { repo: { owner: 'org', name: 'api' }, issueNumber: 'ENG-7' },
    ])
  })

  it('undetermined: nothing is read before the answer, then the read runs', async () => {
    const run = await setup({ defaultRepo: 'org/web' })
    await run.say('list open issues')
    expect(run.held.map(h => h.repo)).toEqual(['org/web'])
    expect(run.reads).toEqual([])
    expect(run.texts()).toEqual([])
    await run.held[0]!.resume({ id: 'github' })
    expect(run.reads).toEqual([{ id: 'github' }])
    expect(run.texts()).toEqual([expect.stringContaining('org/web')])
  })

  it('no repository: asks which before any read', async () => {
    const run = await setup()
    await run.say('list open issues')
    expect(run.reads).toEqual([])
    expect(run.held).toEqual([])
    expect(run.texts()).toEqual([expect.stringMatching(/which/i)])
  })
})
