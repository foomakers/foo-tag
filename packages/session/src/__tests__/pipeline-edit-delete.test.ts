import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { SqliteInputStore } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import type { SlackMessageChange } from '@learnn/slack'
import { handleMention, handleMessageChange, type MentionPipelineDeps } from '../pipeline.js'
import { scriptCoordinator } from '../test-utils/index.js'

const TS = '10.000002'
const change = (o: Partial<SlackMessageChange>): SlackMessageChange => ({
  kind: 'edited',
  teamId: 'T1',
  channelId: 'C_LEARNN_TAG',
  eventId: 'Ev-change',
  userId: 'U1',
  messageTs: TS,
  threadTs: '10.000001',
  text: 'edited',
  ...o,
})

function setup() {
  const db = openTestDb()
  const inputs = new SqliteInputStore(db)
  const publisher = new FakeSlackPublisher()
  const deps: MentionPipelineDeps = {
    config: makeTestConfig(),
    inputs,
    anthropic: scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'ok',
    }),
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  const register = () =>
    inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'E1',
      threadTs: '10.000001',
      text: 'orig',
      eventTs: TS,
    })
  const texts = () =>
    inputs
      .readConversation({
        teamId: 'T1',
        channelId: 'C_LEARNN_TAG',
        threadTs: '10.000001',
        limit: 5,
      })
      .map(i => i.text)
  return { deps, publisher, register, texts, db }
}

describe('edits and deletions in the pipeline', () => {
  it('pending edit replaces silently; pending delete removes', async () => {
    const { deps, publisher, register, texts } = setup()
    register()
    await handleMessageChange(deps, change({}))
    expect(texts()).toEqual(['edited'])
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(texts()).toEqual([])
    expect(publisher.replies).toEqual([])
  })

  it('edit of a consumed input is ignored with a notice in its thread', async () => {
    const { deps, publisher, texts } = setup()
    await handleMention(
      deps,
      makeMentionEvent({ ts: TS, threadTs: '10.000001', text: '<@U_BOT> hello', eventId: 'E1' }),
    )
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    expect(texts()).toEqual(['<@U_BOT> hello'])
    const notice = publisher.replies.slice(before)
    expect(notice).toHaveLength(1)
    expect(notice[0]).toMatchObject({ threadTs: '10.000001' })
    expect(notice[0]?.text).toMatch(/already acted on/)
  })

  it('delete of a consumed input revokes it, no notice; later events are no-ops', async () => {
    const { deps, publisher, db } = setup()
    await handleMention(
      deps,
      makeMentionEvent({ ts: TS, threadTs: '10.000001', text: '<@U_BOT> hello', eventId: 'E1' }),
    )
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    await handleMessageChange(deps, change({}))
    expect(publisher.replies.length).toBe(before)
    const row = db.prepare('SELECT revoked_at FROM inputs').get() as { revoked_at: string | null }
    expect(row.revoked_at).not.toBeNull()
  })

  it('never-registered messages and unbound channels are no-ops', async () => {
    const { deps, publisher, register, texts } = setup()
    register()
    await handleMessageChange(deps, change({ messageTs: '99.1' }))
    await handleMessageChange(deps, change({ channelId: 'C_OTHER' }))
    expect(texts()).toEqual(['orig'])
    expect(publisher.replies).toEqual([])
  })
})
