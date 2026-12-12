import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { SqliteRawEventStore, receiveEvent, type SlackMessageEvent } from '@learnn/slack'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention } from '../pipeline.js'
import { scriptCoordinator } from '../test-utils/index.js'

const logger = createLogger('silent')

/**
 * End-to-end contract over transport + pipeline on one shared database: a mention
 * yields one in-thread reply, and a Slack retry of the same event collapses to a
 * single reply (AC-1, AC-3). Real schema, fakes for Slack publish and Anthropic.
 */
describe('mention→reply flow contract', () => {
  function wire(): {
    deliver: (event: SlackMessageEvent) => Promise<void>
    publisher: FakeSlackPublisher
  } {
    const db = openTestDb()
    const config = makeTestConfig()
    const rawEvents = new SqliteRawEventStore(db)
    const inputs = new SqliteInputStore(db)
    const publisher = new FakeSlackPublisher()
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'the answer',
    })
    const backlog = new FakeGitHubBacklogApi()
    const process = (event: SlackMessageEvent): Promise<void> =>
      handleMention(
        {
          config,
          allowlist: { isAllowed: () => true },
          inputs,
          anthropic,
          publisher,
          backlog,
          logger,
        },
        event,
      )
    const deliver = (event: SlackMessageEvent): Promise<void> =>
      receiveEvent({ rawEvents, botUserId: config.slack.botUserId, process }, event, async () => {})
    return { deliver, publisher }
  }

  it('posts exactly one reply for a mention', async () => {
    const { deliver, publisher } = wire()
    await deliver(makeMentionEvent({ ts: '10.1' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_LEARNN_TAG', threadTs: '10.1', text: 'the answer' },
    ])
  })

  it('collapses a retried delivery to exactly one reply (AC-3)', async () => {
    const { deliver, publisher } = wire()
    const event = makeMentionEvent({ ts: '11.1' })
    await deliver(event)
    await deliver(event)
    expect(publisher.replies).toHaveLength(1)
  })

  it('ignores a non-mention message', async () => {
    const { deliver, publisher } = wire()
    await deliver(makeMentionEvent({ text: 'no mention here' }))
    expect(publisher.replies).toEqual([])
  })
})
