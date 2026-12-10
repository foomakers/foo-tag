import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore, presentAttachmentsIgnored } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue } from '@learnn/connectors'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { FakeSkillExecutor } from '../test-utils/fake-skill-executor.js'
import { CONTEXT_LIMIT, handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, scriptCoordinator } from '../test-utils/index.js'

const logger = createLogger('silent')

function makeDeps(
  anthropic: FakeAnthropicClient,
  issues: BacklogIssue[] = [],
): {
  deps: MentionPipelineDeps
  publisher: FakeSlackPublisher
  backlog: FakeGitHubBacklogApi
} {
  const publisher = new FakeSlackPublisher()
  const backlog = new FakeGitHubBacklogApi({ issues })
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    backlog,
    logger,
  }
  return { deps, publisher, backlog }
}

describe('handleMention pipeline', () => {
  it('answers an answerable mention via the existing answer path (AC-1, AC-4)', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'hi there',
    })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ ts: '111.1', text: 'hey <@U_BOT> hi' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_LEARNN_TAG', threadTs: '111.1', text: 'hi there' },
    ])
  })

  it.each(['<@U_BOT> // between us', '// <@U_BOT>', '<@U_BOT> //', '<@U_BOT>   //   '])(
    'ignores a note %j: no input, no model call, no reply (AC-1, AC-2, AC-4)',
    async text => {
      const anthropic = new FakeAnthropicClient({ reply: 'unused' })
      const { deps, publisher } = makeDeps(anthropic)
      const event = makeMentionEvent({ text })
      await handleMention(deps, event)
      expect(publisher.replies).toEqual([])
      expect(anthropic.prompts).toEqual([])
      expect(deps.inputs.register({ ...event, threadTs: event.ts }).isNew).toBe(true)
    },
  )

  it('still processes a mid-text // mention (AC-3)', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'ok',
    })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ ts: '113.1', text: '<@U_BOT> a // b' }))
    expect(publisher.replies).toHaveLength(1)
  })

  it('posts a "sandbox needed" deferral for a needs-sandbox mention, creating nothing (AC-2)', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'needs-sandbox', confidence: 'high', deferred: 'change the code' },
    })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ ts: '112.1', text: 'hey <@U_BOT> fix the bug' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('change the code')
    expect(publisher.replies[0]?.text).toContain("haven't created one")
  })

  it('bypasses triage for an unwired deterministic command with one notice (AC-3)', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'unused' })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ text: '<@U_BOT> run refine: #13' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text.length).toBeGreaterThan(0)
    expect(anthropic.prompts).toEqual([])
  })

  it('replies to a bare status mention deterministically, no model (AC-1)', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'unused' })
    const { deps, publisher } = makeDeps(anthropic)
    deps.commands = { skills: { runnable: [], errors: [] }, executor: new FakeSkillExecutor() }
    await handleMention(deps, makeMentionEvent({ text: '<@U_BOT> status' }))
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 0')
    expect(anthropic.prompts).toEqual([])
  })

  it('answers a backlog question from the PM-tool connector, not the model (AC-1, AC-2)', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'model should not run' })
    const { deps, publisher, backlog } = makeDeps(anthropic, [
      { number: 12, title: 'Backlog answer', state: 'open', labels: ['P0'], url: 'u12' },
    ])
    await handleMention(
      deps,
      makeMentionEvent({ ts: '112.1', text: 'hey <@U_BOT> open P0 issues' }),
    )
    expect(publisher.replies[0]?.text).toContain('#12 — Backlog answer (open)')
    expect(anthropic.prompts).toEqual([])
    expect(backlog.listCalls[0].repo).toEqual({ owner: 'learnn-com', name: 'learnn-tag' })
  })

  it('declines a write request but answers the read-only backlog portion (AC-4)', async () => {
    const { deps, publisher } = makeDeps(new FakeAnthropicClient(), [
      { number: 12, title: 'Backlog answer', state: 'open', labels: ['P0'], url: 'u12' },
    ])
    await handleMention(
      deps,
      makeMentionEvent({ ts: '113.1', text: 'hey <@U_BOT> create an issue and show open issues' }),
    )
    expect(publisher.replies[0]?.text).toContain("writes and sandbox actions aren't available yet")
    expect(publisher.replies[0]?.text).toContain('#12 — Backlog answer (open)')
  })

  it('replies under an existing thread root', async () => {
    const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ ts: '222.2', threadTs: '200.0' }))
    expect(publisher.replies[0]?.threadTs).toBe('200.0')
  })

  it('posts a graceful notice on coordinator failure (edge case)', async () => {
    const { deps, publisher } = makeDeps(new FakeAnthropicClient({ fail: true }))
    await handleMention(deps, makeMentionEvent())
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('learnn-tag')
  })

  it('answers the read-only part and defers the rest for a mixed request (edge case)', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'mixed', confidence: 'high', deferred: 'open a PR' },
      answer: 'The README explains setup.',
    })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ text: 'hey <@U_BOT> show README and open a PR' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('The README explains setup.')
    expect(publisher.replies[0]?.text).toContain('open a PR')
  })

  it('ignores a mention outside the bound channel', async () => {
    const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ channelId: 'C_OTHER' }))
    expect(publisher.replies).toEqual([])
  })

  it('collapses a re-delivered mention to exactly one reply', async () => {
    const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
    const { deps, publisher } = makeDeps(anthropic)
    const event = makeMentionEvent()
    await handleMention(deps, event)
    await handleMention(deps, event)
    expect(publisher.replies).toHaveLength(1)
  })

  describe('conversation context', () => {
    const answerPrompts = (a: FakeAnthropicClient): string[] =>
      a.prompts.filter(p => !p.includes('You are the triage step'))
    const script = (): FakeAnthropicClient =>
      scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' }, answer: 'ok' })
    const mention = (ts: string, threadTs: string | undefined, text: string, id: string) =>
      makeMentionEvent({ ts, threadTs, text: `<@U_BOT> ${text}`, eventId: id })

    it('includes earlier inputs of the thread on a follow-up (AC-1)', async () => {
      const anthropic = script()
      const { deps } = makeDeps(anthropic)
      await handleMention(deps, mention('1.1', undefined, 'what is X', 'E1'))
      await handleMention(deps, mention('1.2', '1.1', 'and Y', 'E2'))
      const [first, second] = answerPrompts(anthropic)
      expect(first).not.toContain('Earlier')
      expect(second).toContain('what is X')
      expect(second).toContain('and Y')
      expect(second.indexOf('what is X')).toBeLessThan(second.indexOf('and Y'))
    })

    it('adds no context to a first message (AC-2)', async () => {
      const anthropic = script()
      const { deps } = makeDeps(anthropic)
      await handleMention(deps, mention('2.1', undefined, 'hello', 'E1'))
      expect(answerPrompts(anthropic)).toEqual(['hello'])
    })

    it("never leaks another thread's inputs (AC-3)", async () => {
      const anthropic = script()
      const { deps } = makeDeps(anthropic)
      await handleMention(deps, mention('3.1', undefined, 'secret thread A', 'E1'))
      await handleMention(deps, mention('4.1', undefined, 'thread B start', 'E2'))
      await handleMention(deps, mention('4.2', '4.1', 'thread B more', 'E3'))
      const last = answerPrompts(anthropic).at(-1) as string
      expect(last).toContain('thread B start')
      expect(last).not.toContain('secret thread A')
    })

    it('bounds the context on a long thread', async () => {
      const anthropic = script()
      const { deps } = makeDeps(anthropic)
      await handleMention(deps, mention('5.1', undefined, 'msg0', 'E0'))
      for (let n = 1; n <= CONTEXT_LIMIT + 3; n++)
        await handleMention(deps, mention(`5.${n + 1}`, '5.1', `msg${n}`, `E${n}`))
      const last = answerPrompts(anthropic).at(-1) as string
      const lines = last.split('\n').filter(l => l.startsWith('- '))
      expect(lines).toHaveLength(CONTEXT_LIMIT)
      expect(last).not.toContain('- msg0')
      expect(lines.at(-1)).toBe(`- msg${CONTEXT_LIMIT + 2}`)
    })

    it('collapses a duplicate retry before context is read', async () => {
      const anthropic = script()
      const { deps } = makeDeps(anthropic)
      await handleMention(deps, mention('6.1', undefined, 'once', 'E1'))
      await handleMention(deps, mention('6.1', undefined, 'once', 'E1'))
      expect(answerPrompts(anthropic)).toEqual(['once'])
    })
  })

  describe('attachments notice', () => {
    const answerable = () =>
      scriptCoordinator({
        verdict: { verdict: 'answerable', confidence: 'high' },
        answer: 'ok',
      })
    const notices = (p: FakeSlackPublisher) =>
      p.replies.filter(r => r.text === presentAttachmentsIgnored())

    it('posts the notice in-thread alongside the normal reply (AC-1)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeMentionEvent({ ts: '300.1', hasAttachments: true }))
      expect(notices(publisher)).toEqual([
        { channelId: 'C_LEARNN_TAG', threadTs: '300.1', text: presentAttachmentsIgnored() },
      ])
      expect(publisher.replies.some(r => r.text === 'ok')).toBe(true)
    })

    it('posts no notice without attachments (AC-2)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeMentionEvent({ ts: '301.1' }))
      expect(notices(publisher)).toHaveLength(0)
      expect(publisher.replies).toHaveLength(1)
    })

    it('posts exactly one notice per message, not per file (AC-3)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeMentionEvent({ ts: '302.1', hasAttachments: true }))
      expect(notices(publisher)).toHaveLength(1)
    })

    it('does not duplicate the notice on a re-delivered event (AC-4)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      const event = makeMentionEvent({ ts: '303.1', hasAttachments: true })
      await handleMention(deps, event)
      await handleMention(deps, event)
      expect(notices(publisher)).toHaveLength(1)
    })

    it('notices an attachment-only mention alongside the clarification (edge)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(
        deps,
        makeMentionEvent({ ts: '304.1', text: '<@U_BOT>', hasAttachments: true }),
      )
      expect(notices(publisher)).toHaveLength(1)
    })

    it('posts no notice for a // note or an unbound channel', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeMentionEvent({ text: '<@U_BOT> // x', hasAttachments: true }))
      await handleMention(deps, makeMentionEvent({ channelId: 'C_OTHER', hasAttachments: true }))
      expect(publisher.replies).toEqual([])
    })
  })
})
