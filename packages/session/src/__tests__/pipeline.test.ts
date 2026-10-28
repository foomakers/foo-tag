import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue } from '@learnn/connectors'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient } from '../test-utils/index.js'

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
  }
  return { deps, publisher, backlog }
}

describe('handleMention pipeline', () => {
  it('registers the input and posts the Anthropic reply for a non-backlog message', async () => {
    const anthropic = new FakeAnthropicClient({ reply: 'hi there' })
    const { deps, publisher } = makeDeps(anthropic)
    await handleMention(deps, makeMentionEvent({ ts: '111.1', text: 'hey <@U_BOT> hi' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_LEARNN_TAG', threadTs: '111.1', text: 'hi there' },
    ])
    expect(anthropic.prompts).toEqual(['hey hi'])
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
