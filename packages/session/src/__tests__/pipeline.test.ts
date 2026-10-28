import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient } from '../test-utils/index.js'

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
  }
  return { deps, publisher }
}

describe('handleMention pipeline', () => {
  it('registers the input and posts the Anthropic reply in the thread (AC-1, AC-4)', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'hi there' })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ ts: '111.1', text: 'hey <@U_BOT> hi' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_LEARNN_TAG', threadTs: '111.1', text: 'hi there' },
    ])
    expect(anthropic.prompts).toEqual(['hey hi'])
  })

  it('replies under an existing thread root', async () => {
    const { deps, publisher } = makeDeps(new FakeAnthropicClient())
    await handleMention(deps, makeMentionEvent({ ts: '222.2', threadTs: '200.0' }))
    expect(publisher.replies[0]?.threadTs).toBe('200.0')
  })

  it('posts an error message in the thread on Anthropic failure (edge case)', async () => {
    const { deps, publisher } = makeDeps(new FakeAnthropicClient({ fail: true }))
    await handleMention(deps, makeMentionEvent())
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('learnn-tag')
  })

  it('ignores a mention outside the bound channel', async () => {
    const { deps, publisher } = makeDeps(new FakeAnthropicClient())
    await handleMention(deps, makeMentionEvent({ channelId: 'C_OTHER' }))
    expect(publisher.replies).toEqual([])
  })

  it('collapses a re-delivered mention to exactly one reply (AC-3)', async () => {
    const { deps, publisher } = makeDeps(new FakeAnthropicClient())
    const event = makeMentionEvent()
    await handleMention(deps, event)
    await handleMention(deps, event)
    expect(publisher.replies).toHaveLength(1)
  })
})
