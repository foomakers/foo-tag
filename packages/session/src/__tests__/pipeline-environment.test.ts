import { describe, expect, it, vi } from 'vitest'
import { channelRepositories } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { SandboxSnapshot, StartPlan } from '@learnn/execution'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { createLogger } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeToolClient } from '../test-utils/index.js'

const channelId = 'C1'
const thread = { teamId: 'T1', channelId, threadTs: '9.0' }
const codeWork = { verdict: 'needs-sandbox', confidence: 'high' }
const managed: SandboxSnapshot = {
  environmentId: 'e1',
  agent: 'managed-agents',
  provider: 'anthropic',
  model: 'claude-x',
  effort: 'low',
  setupScript: '',
  variables: [],
}
const managedPlan: StartPlan = { ok: true, provider: 'managed-agents', snapshot: managed }
const piPlan: StartPlan = {
  ok: true,
  provider: 'docker-pi',
  snapshot: { ...managed, agent: 'pi' },
}
const locked = { repo: 'org/web', repoLocked: true, environmentId: 'e1' }

function setup(
  plan: StartPlan | Error,
  over: Partial<MentionPipelineDeps> = {},
  { triage = codeWork, failing = false, repos = ['org/web'] } = {},
) {
  const { threadSettings: threads, inputs } = openSqliteStorage().ports.collaboration
  const requests: Parameters<InMemoryFakeSandboxProvider['startJob']>[0][] = []
  const chosen: unknown[] = []
  class Sandbox extends InMemoryFakeSandboxProvider {
    override async startJob(request: (typeof requests)[number]) {
      requests.push(request)
      if (failing) throw new Error('no capacity')
      const job = await super.startJob(request)
      void this.stop(job.jobId)
      return job
    }
  }
  const provider = new Sandbox()
  const publisher = new FakeConversationPublisher()
  const logger = createLogger('silent')
  const progress: string[] = []
  const show = async (_: unknown, text: string) => (progress.push(text), 'progress')
  const defaultRepo = repos.length === 1 ? 'org/web' : undefined
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig({ channels: [{ channelId, allowlist: [], admins: [] }] })),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    inputs,
    anthropic: new FakeToolClient(triage, []),
    publisher,
    logger,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    sandbox: {
      provider: (_channel, name) => (chosen.push(name), provider),
      progress: { open: show, update: async (_target, _ts, text) => void progress.push(text) },
      logger,
    },
    repositories: {
      ofChannel: async () =>
        channelRepositories(
          { channelId },
          { channelId, repos, ...(defaultRepo && { defaultRepo }) },
        ),
      threads,
      ask: async () => {},
    },
    planStart: async () => {
      if (plan instanceof Error) throw plan
      return plan
    },
    ...over,
  }
  let n = 0
  const say = (text = 'fix the login') =>
    handleMention(
      deps,
      makeChannelMessage({
        ...{ channelId, threadTs: thread.threadTs, text, addressed: true },
        eventId: `Ev-${++n}`,
        ts: `9.00000${n}`,
      }),
    )
  // Invisible characters keep the markup of a stored name from going live.
  const said = () =>
    [...publisher.replies.map(r => r.text), ...progress].join('\n').replace(/[\u2062\u2063]/g, '')
  return { say, said, requests, chosen, saved: () => threads.getThreadSettings(thread) }
}

describe('a request that needs code', () => {
  it('starts one sandbox from the plan and locks what its agent fixes', async () => {
    const run = setup(managedPlan)
    await run.say()
    expect(run.requests).toEqual([
      expect.objectContaining({ repo: 'org/web', prompt: 'fix the login', snapshot: managed }),
    ])
    expect(run.chosen).toEqual(['managed-agents'])
    expect(await run.saved()).toEqual({
      ...locked,
      lockedAgent: 'managed-agents',
      model: 'claude-x',
      effort: 'low',
    })
  })

  it('on pi locks only the environment', async () => {
    const run = setup(piPlan)
    await run.say()
    expect(run.chosen).toEqual(['docker-pi'])
    expect(await run.saved()).toEqual({ ...locked, lockedAgent: 'pi' })
  })

  it('a failed start says so and locks nothing', async () => {
    const run = setup(managedPlan, {}, { failing: true })
    await run.say()
    expect(run.said()).toContain('the sandbox is unavailable')
    expect(await run.saved()).toEqual({})
  })

  it('a refused plan starts nothing and lists the valid choices', async () => {
    const refusal = {
      ...{ environment: 'Claude', field: 'model', value: 'gpt-x' },
      allowed: ['claude-x', 'claude-y'],
    } as const
    const run = setup({ ok: false, refusal })
    await run.say()
    expect(run.requests).toEqual([])
    for (const part of ['`Claude`', '`gpt-x`', '`claude-x`, `claude-y`', 'Nothing was started'])
      expect(run.said()).toContain(part)
    expect(run.said()).not.toContain('default repository')
    expect(await run.saved()).toEqual({})
  })

  it('a plan that cannot be read starts nothing', async () => {
    const run = setup(new Error('store down'))
    await run.say()
    expect(run.requests).toEqual([])
    expect(run.said()).toContain('the sandbox is unavailable')
  })

  it('without a plan starts as configured and locks only the repository', async () => {
    const run = setup({ ok: true, provider: 'managed-agents' })
    await run.say()
    expect(run.requests[0]).not.toHaveProperty('snapshot')
    expect(await run.saved()).toEqual({ repo: 'org/web', repoLocked: true })
  })

  it('without a confirmed repository plans nothing and asks which one', async () => {
    const planStart = vi.fn(async () => managedPlan)
    const run = setup(managedPlan, { planStart }, { repos: ['org/web', 'org/api'] })
    await run.say()
    expect(planStart).not.toHaveBeenCalled()
    expect(run.said()).toContain('`org/web`, `org/api`')
  })
})

describe('a pi run on the serverless stack', () => {
  it('is handed to the runner, which starts and locks it', async () => {
    const handOff = vi.fn(async () => true)
    const run = setup(piPlan, { handOff })
    await run.say()
    expect(handOff).toHaveBeenCalledExactlyOnceWith({
      thread,
      before: { eventId: 'Ev-1', eventTs: '9.000001' },
      repo: 'org/web',
      prompt: 'fix the login',
      userId: 'U_HUMAN',
      snapshot: piPlan.snapshot,
    })
    expect(run.requests).toEqual([])
    expect(await run.saved()).toEqual({})
  })

  it('says the sandbox is unavailable when the runner cannot be reached', async () => {
    const run = setup(piPlan, { handOff: async () => false })
    await run.say()
    expect(run.said()).toContain('the sandbox is unavailable')
  })

  it('leaves Managed Agents in the worker', async () => {
    const handOff = vi.fn(async () => true)
    const run = setup(managedPlan, { handOff })
    await run.say()
    expect(handOff).not.toHaveBeenCalled()
    expect(run.requests).toHaveLength(1)
  })
})

it.each([
  ['answerable', { verdict: 'answerable', confidence: 'high' }],
  ['mixed', { verdict: 'mixed', confidence: 'high' }],
  ['low confidence', { verdict: 'needs-sandbox', confidence: 'low' }],
])('a request triaged as %s plans and starts nothing', async (_name, triage) => {
  const planStart = vi.fn(async () => managedPlan)
  const run = setup(managedPlan, { planStart }, { triage })
  await run.say('how does the login work?')
  expect(planStart).not.toHaveBeenCalled()
  expect(run.requests).toEqual([])
  expect(await run.saved()).toEqual({})
})
