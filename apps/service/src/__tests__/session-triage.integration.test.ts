import { describe, it, expect } from 'vitest'
import { makeTestConfig, withChannels } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { receiveEvent, type SlackMessageEvent } from '@learnn/slack'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention } from '@learnn/session'
import { scriptCoordinator, type FakeAnthropicClient } from '@learnn/session/test-utils'
import { openTestDb, SqliteInputStore, SqliteRawEventStore } from '@learnn/storage-sqlite'

const logger = createLogger('silent')

/**
 * T-6 — the composed mention → triage → reply path with fake Slack + fake
 * Anthropic and real Session/transport wiring. Covers the three flows
 * (answerable, needs-sandbox, deterministic-command bypass) and locks the
 * read-only guarantee: the only side effect is an in-thread reply, never a
 * sandbox or external-tool write (there is no such collaborator wired in).
 */
function wire(anthropic: FakeAnthropicClient): {
  deliver: (event: SlackMessageEvent) => Promise<void>
  publisher: FakeSlackPublisher
} {
  const db = openTestDb()
  const config = makeTestConfig()
  const rawEvents = new SqliteRawEventStore(db)
  const inputs = new SqliteInputStore(db)
  const backlog = new FakeGitHubBacklogApi()
  const allowlist = { isAllowed: () => true }
  const publisher = new FakeSlackPublisher()
  const process = (event: SlackMessageEvent): Promise<void> =>
    handleMention(
      { ...withChannels(config), allowlist, inputs, anthropic, publisher, backlog, logger },
      event,
    )
  const deliver = (event: SlackMessageEvent): Promise<void> =>
    receiveEvent({ rawEvents, botUserId: config.channel.botUserId, process }, event, async () => {})
  return { deliver, publisher }
}

describe('triage integration — mention → triage → reply', () => {
  it('answers an answerable mention in the thread, creating nothing (AC-1)', async () => {
    const anthropic = scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'The latest release is v1.2.',
    })
    const { deliver, publisher } = wire(anthropic)
    await deliver(makeMentionEvent({ ts: '10.1', text: 'hey <@U_BOT> latest release?' }))
    expect(publisher.replies).toEqual([
      { channelId: 'C_FOO_TAG', threadTs: '10.1', text: 'The latest release is v1.2.' },
    ])
  })

  it('tells the user a sandbox would be needed, creating nothing (AC-2, AC-4)', async () => {
    const anthropic = scriptCoordinator({
      verdict: {
        verdict: 'needs-sandbox',
        confidence: 'high',
        deferred: 'running a repository skill',
      },
    })
    const { deliver, publisher } = wire(anthropic)
    await deliver(
      makeMentionEvent({ ts: '11.1', text: 'hey <@U_BOT> run the lint skill and push' }),
    )
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('running a repository skill')
    expect(publisher.replies[0]?.text).toContain("haven't created one")
  })

  it('bypasses triage for an unwired `run <skill>:` command — one notice, model never asked (AC-3)', async () => {
    const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
    const { deliver, publisher } = wire(anthropic)
    await deliver(makeMentionEvent({ ts: '12.1', text: '<@U_BOT> run refine: #13' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text.length).toBeGreaterThan(0)
    expect(anthropic.prompts).toEqual([])
  })
})
