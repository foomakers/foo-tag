import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import {
  SqliteInputStore,
  SqlitePendingInputs,
  ingestThreadMessage,
  type IngestDeps,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import type { SlackMessageChange } from '@learnn/slack'
import { handleMention, handleMessageChange, type MentionPipelineDeps } from '../pipeline.js'
import { composeNextRunInput } from '../next-run-input.js'
import { scriptCoordinator } from '../test-utils/index.js'

const change = (o: Partial<SlackMessageChange>): SlackMessageChange => ({
  kind: 'edited',
  teamId: 'T1',
  channelId: 'C_LEARNN_TAG',
  eventId: 'Ev-change',
  userId: 'U1',
  messageTs: '10.000002',
  threadTs: '10.000001',
  text: '<@U_BOT> edited',
  ...o,
})

function setup() {
  const db = openTestDb()
  const pending = new SqlitePendingInputs(db)
  const publisher = new FakeSlackPublisher()
  const deps = {
    config: makeTestConfig(),
    inputs: new SqliteInputStore(db),
    pending,
    anthropic: scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'ok',
    }),
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  } as MentionPipelineDeps
  const ingestDeps: IngestDeps = {
    pending,
    runs: { activeJobId: () => 'J1' },
    isAuthorized: () => true,
    publisher,
    botUserId: 'U_BOT',
  }
  const ingest = (ts: string, text: string) =>
    ingestThreadMessage(ingestDeps, {
      channelId: 'C_LEARNN_TAG',
      threadTs: '10.000001',
      userId: 'U1',
      text,
      ts,
    })
  const register = () =>
    deps.inputs.register({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      eventId: 'E1',
      threadTs: '10.000001',
      text: 'orig',
      eventTs: '10.000002',
    })
  const texts = () =>
    deps.inputs
      .readConversation({
        teamId: 'T1',
        channelId: 'C_LEARNN_TAG',
        threadTs: '10.000001',
        limit: 5,
      })
      .map(i => i.text)
  return { deps, pending, publisher, ingest, register, texts }
}

describe('edit/delete of an input waiting in the pending queue (AC-1, AC-3)', () => {
  it('an edit reaches the next run as the edited text, silently', async () => {
    const { deps, pending, publisher, ingest } = setup()
    await ingest('10.000002', '<@U_BOT> original')
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    expect(composeNextRunInput({ pending }, 'J1')).toEqual(['edited'])
    expect(publisher.replies).toHaveLength(before)
  })

  it('a delete removes the input: the next run omits it', async () => {
    const { deps, pending, ingest } = setup()
    await ingest('10.000002', '<@U_BOT> gone')
    await ingest('10.000003', '<@U_BOT> kept')
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(composeNextRunInput({ pending }, 'J1')).toEqual(['kept'])
  })

  it('control: a change to a message that is not queued is a silent no-op', async () => {
    const { deps, pending, publisher, ingest } = setup()
    await ingest('10.000009', '<@U_BOT> other')
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    expect(pending.listPending('J1')).toEqual(['other'])
    expect(publisher.replies).toHaveLength(before)
  })
})

describe('inputs-store path is unchanged when deps.pending is wired (not in the queue)', () => {
  it('control: an edit of a store input not in the queue is applied silently', async () => {
    const { deps, publisher, register, texts } = setup()
    register()
    await handleMessageChange(deps, change({ text: 'edited' }))
    expect(texts()).toEqual(['edited'])
    expect(publisher.replies).toEqual([])
  })

  it('control: a delete of a store input not in the queue removes it', async () => {
    const { deps, register, texts } = setup()
    register()
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(texts()).toEqual([])
  })

  it('control: an edit of an input already acted on posts the notice', async () => {
    const { deps, publisher, texts } = setup()
    await handleMention(
      deps,
      makeMentionEvent({
        ts: '10.000002',
        threadTs: '10.000001',
        text: '<@U_BOT> hello',
        eventId: 'E1',
      }),
    )
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ text: 'edited' }))
    expect(texts()).toEqual(['<@U_BOT> hello'])
    const notice = publisher.replies.slice(before)
    expect(notice).toHaveLength(1)
    expect(notice[0]?.text).toMatch(/already acted on/)
  })
})
