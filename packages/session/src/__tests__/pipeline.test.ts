import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, scriptCoordinator } from '../test-utils/index.js'

const logger = createLogger('silent')

function makeDeps(anthropic: FakeAnthropicClient): {
  deps: MentionPipelineDeps
  publisher: FakeSlackPublisher
} {
  const publisher = new FakeSlackPublisher()
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    logger,
  }
  return { deps, publisher }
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

  it('bypasses triage for a deterministic command and posts nothing (AC-3)', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'unused' })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ text: '<@U_BOT> run refine: #13' }))
    expect(publisher.replies).toEqual([])
    expect(anthropic.prompts).toEqual([])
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
})
