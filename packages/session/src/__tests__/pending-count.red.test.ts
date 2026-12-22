import { testAdmission } from '../test-utils/test-admission.js'
import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { presentError, SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { scriptCoordinator, FakeAnthropicClient, FakeSkillExecutor } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

const wired = (
  executor: FakeSkillExecutor = new FakeSkillExecutor(),
): {
  skills: NonNullable<MentionPipelineDeps['commands']>['skills']
  executor: FakeSkillExecutor
} => ({
  skills: {
    runnable: [
      {
        name: 'refine',
        path: '.agents/skills/refine/SKILL.md',
        frontmatter: {
          name: 'refine',
          description: 'the refine skill',
          connectors: [],
          levels: [],
        },
      },
    ],
    errors: [],
  },
  executor,
})

// r1-4: AC-1 'pending (unprocessed)' — an answered mention is not pending.
async function setup(
  verdict: string,
  extra: { commands?: ReturnType<typeof wired>; failAnswer?: boolean; failTriage?: boolean } = {},
): Promise<{ deps: MentionPipelineDeps; publisher: FakeSlackPublisher }> {
  const publisher = new FakeSlackPublisher()
  const deps: MentionPipelineDeps = {
    config: makeTestConfig({ commandAllowlist: ['U_HUMAN'] }),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic: extra.failTriage
      ? new FakeAnthropicClient({ fail: true })
      : scriptCoordinator({
          verdict: { verdict, confidence: 'high', deferred: 'do it' },
          failAnswer: extra.failAnswer,
        }),
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    ...(extra.commands === undefined
      ? {}
      : {
          commands: {
            skills: extra.commands.skills,
            admission: await testAdmission(publisher, extra.commands.executor),
          },
        }),
  }
  return { deps, publisher }
}

const T = '2.1'
const mention = (eventId: string, text: string): ReturnType<typeof makeMentionEvent> =>
  makeMentionEvent({
    eventId,
    ts: eventId === 'E1' ? T : `2.${eventId.length}${eventId}`,
    threadTs: T,
    text,
  })

it('r1-1 refuses legacy runnable commands without shared admission', async () => {
  const executor = new FakeSkillExecutor()
  const { deps, publisher } = await setup('answerable')
  // Simulate a JS caller still providing only the old executor.
  deps.commands = { skills: wired().skills, executor } as unknown as NonNullable<
    MentionPipelineDeps['commands']
  >
  await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      handleMention(deps, mention(`E${i}`, '<@U_BOT> run refine: story 1')),
    ),
  )
  expect(executor.invocations).toHaveLength(0)
  expect(publisher.replies).toHaveLength(5)
  expect(publisher.replies.every(r => r.text.includes("isn't available"))).toBe(true)
})

describe('pending (unprocessed) input count (r1-4)', () => {
  it('r2-6 completes the input only after an immediate open error reaches its thread', async () => {
    const executor = new FakeSkillExecutor(() => {
      throw new Error('private provider details')
    })
    const { deps, publisher } = await setup('answerable', { commands: wired(executor) })
    const event = mention('E1', '<@U_BOT> run refine: story 1')
    const sent = Promise.withResolvers<void>()
    const original = publisher.publishInThread.bind(publisher)
    publisher.publishInThread = async reply => {
      await sent.promise
      await original(reply)
    }
    const done = handleMention(deps, event)
    const pending = () => deps.inputs.pendingCount(event.channelId, T)
    const settled = Promise.allSettled([done])
    await new Promise(resolve => setImmediate(resolve))
    expect(pending()).toBe(1)
    sent.resolve()
    await settled
    await handleMention(deps, event)
    expect(publisher.replies).toEqual([
      { channelId: event.channelId, threadTs: T, text: presentError('tagbot') },
    ])
    expect(executor.invocations).toHaveLength(1)
    expect(pending()).toBe(0)
    await expect(done).resolves.toBeUndefined()
  })

  it('r2-g3-w1: an answered mention is not pending when status follows in the thread', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> what does this repo do?'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w2: the count does not grow with every answered mention', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> what does this repo do?'))
    await handleMention(deps, mention('E3', '<@U_BOT> and how is it tested?'))
    await handleMention(deps, mention('E4', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(3)
    expect(publisher.replies[2]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w3: a deferred (sandbox-needed) mention that was replied to is not pending', async () => {
    const { deps, publisher } = await setup('needs-sandbox')
    await handleMention(deps, mention('E1', '<@U_BOT> fix the bug'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-i1: answered mention + a still-unhandled input counts only the unhandled one', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> what does this repo do?'))
    deps.inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'EvUnhandled',
      threadTs: T,
      text: 'registered, never handled',
    })
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 1')
  })

  it('r2-g3-c1: a registered-but-unhandled input is still reported pending', async () => {
    const { deps, publisher } = await setup('answerable')
    deps.inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'EvUnhandled',
      threadTs: T,
      text: 'registered, never handled',
    })
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 1')
  })

  it('r2-g3-c2: status alone in a fresh thread reports zero pending', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w4: an answered backlog question is not pending when status follows', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> what are the open issues?'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w5: an answered unwired skills command is not pending', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> skills'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w6: an answered unwired run command is not pending', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> run refine: story 1'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w7: a prior answered status is not pending for the next status', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT> status'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w8: an answered wired skills command is not pending', async () => {
    const { deps, publisher } = await setup('answerable', { commands: wired() })
    await handleMention(deps, mention('E1', '<@U_BOT> skills'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w9: an answered wired run of a resolved skill (completed) is not pending', async () => {
    const { deps, publisher } = await setup('answerable', { commands: wired() })
    await handleMention(deps, mention('E1', '<@U_BOT> run refine: story 1'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w10: a prior answered status (wired) is not pending for the next status', async () => {
    const { deps, publisher } = await setup('answerable', { commands: wired() })
    await handleMention(deps, mention('E1', '<@U_BOT> status'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w11: a mention answered with an error notice (answer failed) is handled, not pending', async () => {
    const { deps, publisher } = await setup('answerable', { failAnswer: true })
    await handleMention(deps, mention('E1', '<@U_BOT> what does this repo do?'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w12: a mixed (answer + deferred part) mention answered is handled, not pending', async () => {
    const { deps, publisher } = await setup('mixed')
    await handleMention(deps, mention('E1', '<@U_BOT> explain the repo and fix the bug'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w13: a bare mention answered with a clarification is handled, not pending', async () => {
    const { deps, publisher } = await setup('answerable')
    await handleMention(deps, mention('E1', '<@U_BOT>'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w14: a mention whose triage failed (error notice) is handled, not pending', async () => {
    const { deps, publisher } = await setup('answerable', { failTriage: true })
    await handleMention(deps, mention('E1', '<@U_BOT> what does this repo do?'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w15: an answered wired run of an unavailable skill is not pending', async () => {
    const { deps, publisher } = await setup('answerable', { commands: wired() })
    await handleMention(deps, mention('E1', '<@U_BOT> run nosuch: x'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })

  it('r2-g3-w16: an answered wired run whose executor failed (error notice) is not pending', async () => {
    const failing = new FakeSkillExecutor(() => ({ status: 'failed', output: '' }))
    const { deps, publisher } = await setup('answerable', { commands: wired(failing) })
    await handleMention(deps, mention('E1', '<@U_BOT> run refine: x'))
    await handleMention(deps, mention('E2', '<@U_BOT> status'))
    expect(publisher.replies).toHaveLength(2)
    expect(publisher.replies[1]?.text).toContain('Pending inputs: 0')
  })
})
