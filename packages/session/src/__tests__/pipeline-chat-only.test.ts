import { describe, expect, it, onTestFinished } from 'vitest'
import {
  presentBudgetBlock,
  presentError,
  presentInputQueued,
  presentUnauthorized,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { MemoryProposals } from '@learnn/execution'
import { createLogger, type ChannelMessage } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore, SqlitePendingInputs } from '@learnn/storage-sqlite'
import { BudgetRefusal } from '../coordinator.js'
import { ThreadRuns } from '../next-run-input.js'
import { handleMention, handleMessageChange, type MentionPipelineDeps } from '../pipeline.js'
import {
  FakeAnthropicClient,
  FakeSkillExecutor,
  isClassifyPrompt,
  scriptCoordinator,
} from '../test-utils/index.js'

const channelId = 'C_CHAT_ONLY'
const threadTs = '1700000000.000100'
const answerable = { verdict: 'answerable', confidence: 'high' }
const repositoryQuestion = /\bwhich repo(?:sitory)?\b[^?]*\?/i
const setupGuidance = /bind|configur|connect|set up|link/i

function setup(
  anthropic = scriptCoordinator({ verdict: answerable, answer: 'The general answer.' }),
) {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const publisher = new FakeConversationPublisher()
  const logger = createLogger('silent')
  const config = makeTestConfig({ commandAllowlist: ['U_HUMAN'] })
  const inputs = new SqliteInputStore(db)
  const calls = { allowlist: 0, memory: 0, sandbox: 0, backlog: 0 }
  const tracker = new FakeGitHubBacklogApi({
    issues: [
      {
        number: 12,
        identifier: 'TEAM-12',
        title: 'Authorized tracker result',
        state: 'open',
        labels: [],
        url: 'https://example.test/TEAM-12',
      },
    ],
  })
  const deps: MentionPipelineDeps = {
    ...withChannels({
      ...config,
      channels: [...config.channels, { channelId, allowlist: [], admins: [] }],
    }),
    allowlist: {
      isAllowed: () => {
        calls.allowlist++
        return true
      },
    },
    inputs,
    runs: new ThreadRuns(new SqlitePendingInputs(db)),
    anthropic: {
      complete: anthropic.complete.bind(anthropic),
      async memoryReply() {
        calls.memory++
        return { text: 'Unexpected repository memory', receipts: [] }
      },
    },
    memory: new MemoryProposals(publisher, () => null),
    publisher,
    backlog: () => {
      calls.backlog++
      return tracker
    },
    logger,
    sandbox: {
      provider: () => {
        calls.sandbox++
        throw new Error('Unexpected sandbox')
      },
      progress: { open: async () => 'progress', update: async () => {} },
      logger,
    },
  }
  let sequence = 0
  const say = (text: string, overrides: Partial<ChannelMessage> = {}) =>
    handleMention(
      deps,
      makeChannelMessage({
        text,
        channelId,
        threadTs,
        eventId: `Ev-${++sequence}`,
        ts: `1700000000.${String(100 + sequence).padStart(6, '0')}`,
        ...overrides,
      }),
    )
  return { deps, inputs, calls, tracker, publisher, say }
}

describe('chat-only channel pipeline', () => {
  it('R179-11 still closes an uncertain refusal after its channel lost the repository', async () => {
    const { deps, inputs, publisher, say } = setup()
    deps.allowlist = { isAllowed: () => true, isAdmin: () => true }
    const refused = makeChannelMessage({
      text: 'refine #1',
      channelId,
      threadTs,
      eventId: 'refused',
    })
    await inputs.register({
      channelId,
      threadTs,
      teamId: refused.teamId,
      eventId: refused.eventId,
      text: refused.text,
      authorId: refused.userId,
      eventTs: refused.ts,
      messageTs: refused.ts,
    })
    await inputs.rejectWithRepositoryNotice(refused, 'Install the App')
    await inputs.claimRepositoryNotice(refused, 'lost-claim')

    await say('close refusal: told the requester')

    expect(publisher.replies.map(r => r.text)).toEqual([
      expect.stringMatching(/closed 1 .*not resent/i),
    ])
  })

  it('answers in thread and gives a queued follow-up its conversation context', async () => {
    const answering = Promise.withResolvers<void>()
    const release = Promise.withResolvers<string>()
    const anthropic = new FakeAnthropicClient(prompt => {
      if (isClassifyPrompt(prompt)) {
        const missingContext =
          prompt.includes('And what happens next?') && !prompt.includes('What is photosynthesis?')
        return JSON.stringify({ ...answerable, confidence: missingContext ? 'low' : 'high' })
      }
      if (prompt === 'What is photosynthesis?') {
        answering.resolve()
        return release.promise
      }
      return /Earlier.*\n[\s\S]*What is photosynthesis\?[\s\S]*And what happens next\?/.test(prompt)
        ? 'Light supplies energy for the process.'
        : 'Missing conversation context.'
    })
    const { say, publisher, calls } = setup(anthropic)
    const first = say('What is photosynthesis?', { ts: threadTs })
    try {
      await Promise.race([answering.promise, first])
      await say('And what happens next?', { addressed: false })
    } finally {
      release.resolve('Plants use light to make sugars.')
      await first
    }

    expect(publisher.replies.map(reply => reply.text)).toEqual([
      presentInputQueued(),
      'Plants use light to make sugars.',
      'Light supplies energy for the process.',
    ])
    expect(
      publisher.replies.every(
        reply => reply.channelId === channelId && reply.threadTs === threadTs,
      ),
    ).toBe(true)
    expect(anthropic.prompts.every(prompt => !prompt.includes('foomakers/foo-tag'))).toBe(true)
    expect(calls).toMatchObject({ memory: 0, sandbox: 0, backlog: 0 })
  })

  it.each([
    'How do I use #2563eb as a text color in CSS?',
    'How do I use #123 as a text color in CSS?',
    'What are the details of #123 as a CSS color?',
  ])('answers the general question "%s"', async prompt => {
    const answer = 'Use the color property to set the text color.'
    const { say, publisher, calls } = setup(scriptCoordinator({ verdict: answerable, answer }))
    await say(prompt)

    expect(publisher.replies).toEqual([{ channelId, threadTs, text: answer }])
    expect(calls).toMatchObject({ memory: 0, sandbox: 0, backlog: 0 })
  })

  it.each(['What is the status of #12?', 'Can you summarize #12?', 'Give me an update on #12'])(
    'asks which repository for "%s"',
    async prompt => {
      const anthropic = scriptCoordinator({
        verdict:
          '{"verdict":"needs-sandbox","confidence":"high","deferred":"read #12","backlog":true}',
      })
      const { say, publisher, calls } = setup(anthropic)
      await say(prompt)

      expect(publisher.replies).toEqual([
        { channelId, threadTs, text: expect.stringMatching(repositoryQuestion) },
      ])
      expect(anthropic.prompts).toHaveLength(1)
      expect(calls).toMatchObject({ memory: 0, sandbox: 0, backlog: 0 })
    },
  )

  const backlogVerdict =
    '{"verdict":"needs-sandbox","confidence":"high","deferred":"read backlog issue #12","backlog":true}'

  it.each([
    ['Markdown', `\`\`\`json\n${backlogVerdict}\n\`\`\``],
    ['prose', `Triage result: ${backlogVerdict} End of result.`],
  ])('asks which repository when the verdict is wrapped in %s', async (_wrapper, verdict) => {
    const anthropic = scriptCoordinator({ verdict })
    const { say, publisher, calls } = setup(anthropic)
    await say('Can you summarize #12?')

    expect(anthropic.prompts).toHaveLength(1)
    expect(calls).toMatchObject({ memory: 0, sandbox: 0, backlog: 0 })
    expect(publisher.replies).toEqual([
      { channelId, threadTs, text: expect.stringMatching(repositoryQuestion) },
    ])
    expect(publisher.replies[0]?.text).toMatch(setupGuidance)
  })

  it('leaves unknown channels silent without checking the allowlist', async () => {
    const { say, publisher, calls } = setup()
    await say('Show open issues', { channelId: 'C_UNKNOWN' })

    expect(publisher.replies).toEqual([])
    expect(calls).toEqual({ allowlist: 0, memory: 0, sandbox: 0, backlog: 0 })
  })

  it('refuses an unauthorized mention and drops an unauthorized unaddressed reply', async () => {
    const anthropic = new FakeAnthropicClient()
    const { deps, say, publisher, calls, inputs } = setup(anthropic)
    deps.allowlist = { isAllowed: () => false }
    await say('Show open issues')
    await say('What is photosynthesis?', { addressed: false })

    expect(publisher.replies).toEqual([{ channelId, threadTs, text: presentUnauthorized() }])
    expect(anthropic.prompts).toEqual([])
    expect(calls.backlog).toBe(0)
    expect(await inputs.readConversation({ teamId: 'T1', channelId, threadTs, limit: 5 })).toEqual(
      [],
    )
  })

  it('asks which repository for backlog, waits after naming one, and reads only the configured tracker', async () => {
    const anthropic = new FakeAnthropicClient(prompt =>
      isClassifyPrompt(prompt) && /Request: Show open issues/.test(prompt)
        ? '{"verdict":"needs-sandbox","confidence":"high","deferred":"list open issues","backlog":true}'
        : JSON.stringify(answerable),
    )
    const { say, publisher, calls, tracker, deps } = setup(anthropic)
    await say('Show open issues')
    await say('private/other-repo')
    await say('Show open issues for private/other-repo')

    const firstReply = publisher.replies[0]?.text ?? ''
    expect.soft(firstReply).toMatch(repositoryQuestion)
    expect.soft(firstReply).toMatch(setupGuidance)
    expect.soft(publisher.replies.at(-1)?.text ?? '').toMatch(repositoryQuestion)
    expect(calls).toMatchObject({ sandbox: 0, backlog: 0 })

    deps.config = {
      ...deps.config,
      linear: { teamKey: 'TEAM' },
      channels: deps.config.channels.map(channel =>
        channel.channelId === channelId
          ? { ...channel, repo: 'org/authorized', tracker: 'linear' }
          : channel,
      ),
    }
    await say('What is the status of TEAM-12?')

    expect(tracker.getCalls).toEqual([
      { repo: { owner: 'org', name: 'authorized' }, issueNumber: 'TEAM-12' },
    ])
    expect(tracker.listCalls).toEqual([])
    expect(publisher.replies.at(-1)?.text).toContain('TEAM-12 — Authorized tracker result')
  })

  it.each([
    ['change the code', false, /repositor/i],
    ['summarize #12', true, repositoryQuestion],
  ] as const)(
    'answers the general part of a mixed request and defers "%s"',
    async (deferred, backlog, guidance) => {
      const anthropic = scriptCoordinator({
        verdict: JSON.stringify({ verdict: 'mixed', confidence: 'high', deferred, backlog }),
        answer: 'A loop repeats a set of instructions.',
      })
      const { say, publisher, calls } = setup(anthropic)
      await say(`Explain loops, and ${deferred}.`)

      const reply = publisher.replies.map(message => message.text).join('\n')
      expect(reply).toContain('A loop repeats a set of instructions.')
      expect(reply).toMatch(guidance)
      expect(calls).toMatchObject({ memory: 0, sandbox: 0, backlog: 0 })
    },
  )

  it.each([
    ['Fix the code', { verdict: 'needs-sandbox', confidence: 'high' }],
    ['Maybe fix it', { verdict: 'answerable', confidence: 'low' }],
    ['run refine: #12', null],
    ['skills', null],
  ] as const)(
    'gives repository setup guidance for "%s" without starting work',
    async (prompt, verdict) => {
      const anthropic = verdict ? scriptCoordinator({ verdict }) : new FakeAnthropicClient()
      const { deps, say, publisher, calls } = setup(anthropic)
      const executor = new FakeSkillExecutor()
      deps.commands = {
        skills: {
          runnable: [
            {
              name: 'refine',
              path: '.agents/skills/refine/SKILL.md',
              frontmatter: {
                name: 'refine',
                description: 'Refine work',
                connectors: [],
                levels: [],
              },
            },
          ],
          errors: [],
        },
        executor,
      }
      await say(prompt)

      expect(publisher.replies).toEqual([
        { channelId, threadTs, text: expect.stringMatching(/repositor/i) },
      ])
      expect(publisher.replies[0]?.text).toMatch(setupGuidance)
      expect(calls).toMatchObject({ memory: 0, sandbox: 0, backlog: 0 })
      expect(executor.invocations).toEqual([])
      expect(anthropic.prompts).toHaveLength(verdict ? 1 : 0)
    },
  )

  it.each(['run', 'job', 'day'] as const)('keeps the existing %s budget refusal', async binding => {
    const block = { id: 1, type: 'budget' as const, binding, reason: `${binding} limit reached` }
    const anthropic = new FakeAnthropicClient(() => {
      throw new BudgetRefusal(block)
    })
    const { say, publisher } = setup(anthropic)
    await say('What is photosynthesis?')

    expect(publisher.replies).toEqual([{ channelId, threadTs, text: presentBudgetBlock(block) }])
  })

  it('keeps the existing coordinator error reply', async () => {
    const { say, publisher, deps } = setup(new FakeAnthropicClient({ fail: true }))
    await say('What is photosynthesis?')

    expect(publisher.replies).toEqual([
      { channelId, threadTs, text: presentError(deps.config.channel.botName) },
    ])
  })

  it('updates and deletes a pending chat-only input', async () => {
    const { deps, inputs, publisher } = setup()
    const conversation = { teamId: 'T1', channelId, threadTs }
    await inputs.register({
      ...conversation,
      eventId: 'original',
      eventTs: threadTs,
      messageTs: threadTs,
      authorId: 'U_HUMAN',
      text: 'Original',
    })
    const change = { ...conversation, messageTs: threadTs, userId: 'U_HUMAN' }
    await handleMessageChange(deps, {
      ...change,
      kind: 'edited',
      eventId: 'edit',
      text: 'In its place',
    })
    expect
      .soft((await inputs.readConversation({ ...conversation, limit: 5 })).map(input => input.text))
      .toEqual(['In its place'])

    await handleMessageChange(deps, { ...change, kind: 'deleted', eventId: 'delete' })
    expect(await inputs.readConversation({ ...conversation, limit: 5 })).toEqual([])
    expect(publisher.replies).toEqual([])
  })
})
