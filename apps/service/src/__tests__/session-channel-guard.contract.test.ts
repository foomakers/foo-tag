import { describe, it, expect } from 'vitest'
import { makeTestConfig, withChannels } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { receiveEvent, type SlackMessageEvent } from '@learnn/slack'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import { openTestDb, SqliteInputStore, SqliteRawEventStore } from '@learnn/storage-sqlite'

const logger = createLogger('silent')

/**
 * End-to-end channel guard over transport + pipeline on one shared database: a
 * human mention in a channel that is NOT bound to a repository is still persisted
 * before ack (AC-5) but triggers no reply and registers no collaboration input
 * (AC-1). The bound channel keeps replying (AC-2, #9 regression). Binding is a
 * live config lookup, so a channel bound after an ignored mention responds to the
 * next one (boundary). Real schema, fakes for Slack publish and Anthropic.
 */
describe('channel guard contract', () => {
  function wire(channels?: { channelId: string; repo: string }[]): {
    deliver: (event: SlackMessageEvent) => Promise<void>
    publisher: FakeSlackPublisher
    rawEventCount: () => number
    inputCount: () => Promise<number>
    authorizationCount: () => number
    authorized: () => string[]
  } {
    const db = openTestDb()
    const config = makeTestConfig(
      channels && {
        channels: channels.map(binding => ({ ...binding, allowlist: [], admins: [] })),
      },
    )
    const rawEvents = new SqliteRawEventStore(db)
    const inputs = new SqliteInputStore(db)
    const publisher = new FakeSlackPublisher()
    const backlog = new FakeGitHubBacklogApi()
    let checks = 0
    const authorized: string[] = []
    const allowlist = {
      isAllowed: (channelId: string) => {
        checks++
        authorized.push(channelId)
        return true
      },
    }
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'the answer',
    })
    const process = (event: SlackMessageEvent): Promise<void> =>
      handleMention(
        { ...withChannels(config), allowlist, inputs, anthropic, publisher, backlog, logger },
        event,
      )
    const deliver = (event: SlackMessageEvent): Promise<void> =>
      receiveEvent(
        { rawEvents, botUserId: config.channel.botUserId, process },
        event,
        async () => {},
      )
    return {
      deliver,
      publisher,
      rawEventCount: () =>
        (db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }).n,
      inputCount: () => inputs.count(),
      authorizationCount: () => checks,
      authorized: () => authorized,
    }
  }

  it('persists but takes no action for a mention in an unbound channel (AC-1, AC-5)', async () => {
    const { deliver, publisher, rawEventCount, inputCount, authorizationCount } = wire()
    await deliver(makeMentionEvent({ channelId: 'C_OTHER', eventId: 'Ev_unbound' }))
    expect(publisher.replies).toEqual([])
    expect(await inputCount()).toBe(0)
    expect(rawEventCount()).toBe(1)
    expect(authorizationCount()).toBe(0)
  })

  it.each([
    { botId: 'B1' },
    { subtype: 'bot_message' },
    { userId: 'U_BOT' },
    { text: '<@U_BOT> // private note' },
  ])('ignores %j before authorization', async fields => {
    const { deliver, publisher, inputCount, authorizationCount } = wire()
    await deliver(makeMentionEvent(fields))
    expect(authorizationCount()).toBe(0)
    expect(await inputCount()).toBe(0)
    expect(publisher.replies).toEqual([])
  })

  it('still replies in the bound channel (AC-2, #9 regression)', async () => {
    const { deliver, publisher } = wire()
    await deliver(makeMentionEvent({ ts: '10.1' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_FOO_TAG', threadTs: '10.1', text: 'the answer' },
    ])
  })

  it('an ignored unbound mention does not suppress a later bound mention (boundary, live lookup)', async () => {
    const { deliver, publisher, rawEventCount } = wire()
    await deliver(makeMentionEvent({ channelId: 'C_OTHER', eventId: 'Ev_unbound', ts: '9.1' }))
    await deliver(makeMentionEvent({ eventId: 'Ev_bound', ts: '9.2' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_FOO_TAG', threadTs: '9.2', text: 'the answer' },
    ])
    expect(rawEventCount()).toBe(2)
  })

  it('serves two bound channels independently and ignores a third (N bindings)', async () => {
    const { deliver, publisher, inputCount, rawEventCount, authorized } = wire([
      { channelId: 'C1', repo: 'o/a' },
      { channelId: 'C2', repo: 'o/b' },
    ])
    await deliver(makeMentionEvent({ channelId: 'C1', eventId: 'E1', ts: '1.1' }))
    await deliver(makeMentionEvent({ channelId: 'C2', eventId: 'E2', ts: '2.1' }))
    await deliver(makeMentionEvent({ channelId: 'C3', eventId: 'E3', ts: '3.1' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C1', threadTs: '1.1', text: 'the answer' },
      { channelId: 'C2', threadTs: '2.1', text: 'the answer' },
    ])
    expect(await inputCount()).toBe(2)
    // AC-3: the unbound mention is persisted raw; AC-4: authorization never crosses channels.
    expect(rawEventCount()).toBe(3)
    expect(authorized()).toEqual(['C1', 'C2'])
  })

  it('zero bindings acts in no channel', async () => {
    const { deliver, publisher } = wire([])
    await deliver(makeMentionEvent({ ts: '5.1' }))
    expect(publisher.replies).toEqual([])
  })
})
