import { describe, it, expect } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { createLogger, type ChannelChange } from '@learnn/shared'
import { openTestDb, SqliteInputStore, SqlitePendingInputs } from '@learnn/storage-sqlite'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { handleMention, handleMessageChange, type MentionPipelineDeps } from '../pipeline.js'
import { ThreadRuns } from '../next-run-input.js'
import { FakeSkillExecutor, scriptCoordinator } from '../test-utils/index.js'

const TS = '10.000002'
const change = (o: Partial<ChannelChange>): ChannelChange => ({
  kind: 'edited',
  teamId: 'T1',
  channelId: 'C_FOO_TAG',
  eventId: 'Ev-change',
  userId: 'U_HUMAN',
  messageTs: TS,
  threadTs: '10.000001',
  text: 'edited',
  ...o,
})

function setup() {
  const db = openTestDb()
  const inputs = new SqliteInputStore(db)
  const publisher = new FakeConversationPublisher()
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    commandAllowlist: ['U_HUMAN'],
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
      channelId: 'C_FOO_TAG',
      eventId: 'E1',
      threadTs: '10.000001',
      text: 'orig',
      eventTs: TS,
    })
  const texts = async () =>
    (
      await inputs.readConversation({
        teamId: 'T1',
        channelId: 'C_FOO_TAG',
        threadTs: '10.000001',
        limit: 5,
      })
    ).map(i => i.text)
  return { deps, publisher, register, texts, db }
}
describe.each(['edited', 'deleted'] as const)('in-flight message %s', kind => {
  it.each(['status', 'skills', 'run missing: test', 'question'])(
    'freezes "%s" before the reply and marks it processed only after publication',
    async text => {
      const { deps, publisher, db } = setup()
      if (text !== 'question') deps.runs = new ThreadRuns(new SqlitePendingInputs(db))
      if (text !== 'status') {
        deps.commands = { skills: { runnable: [], errors: [] }, executor: new FakeSkillExecutor() }
      }
      const posting = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      deps.publisher = {
        async publishInThread(reply) {
          await publisher.publishInThread(reply)
          if (publisher.replies.length === 1) {
            posting.resolve()
            await release.promise
          }
        },
      }
      const row = () =>
        db.prepare('SELECT text, consumed_at, revoked_at, processed FROM inputs').get()
      const run = handleMention(deps, makeChannelMessage({ ts: TS, threadTs: '10.000001', text }))
      await posting.promise
      const before = row()
      await handleMessageChange(deps, change({ kind }))
      release.resolve()
      await run
      expect.soft(before).toMatchObject({ text, consumed_at: expect.any(String), processed: 0 })
      expect.soft(row()).toMatchObject({
        text,
        consumed_at: expect.any(String),
        revoked_at: kind === 'deleted' ? expect.any(String) : null,
        processed: 1,
      })
      const notices = publisher.replies.slice(1).map(reply => reply.text)
      expect(notices).toEqual(
        kind === 'edited' ? [expect.stringMatching(/already acted on.*redo/)] : [],
      )
    },
  )
})

describe('edits and deletions in the pipeline', () => {
  it('freezes a standalone input when triage receives it', async () => {
    const { deps, publisher, texts } = setup()
    // Hold triage open so the edit lands while triage has the input.
    const triage = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { anthropic } = deps
    deps.anthropic = {
      complete: async (prompt, signal) => {
        triage.resolve()
        await release.promise
        return anthropic.complete(prompt, signal)
      },
    }
    const run = handleMention(
      deps,
      makeChannelMessage({ ts: TS, threadTs: '10.000001', text: 'one' }),
    )
    await triage.promise
    await handleMessageChange(deps, change({ text: 'two' }))
    release.resolve()
    await run
    expect(await texts()).toEqual(['one'])
    expect(publisher.replies[0]?.text).toContain('already acted on')
  })

  it('pending edit replaces silently; pending delete removes', async () => {
    const { deps, publisher, register, texts } = setup()
    await register()
    await handleMessageChange(deps, change({}))
    expect(await texts()).toEqual(['edited'])
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(await texts()).toEqual([])
    expect(publisher.replies).toEqual([])
  })

  it('edit of a consumed input is ignored with a notice in its thread', async () => {
    const { deps, publisher, texts } = setup()
    await handleMention(
      deps,
      makeChannelMessage({ ts: TS, threadTs: '10.000001', text: 'hello', eventId: 'E1' }),
    )
    const before = publisher.replies.length
    await handleMessageChange(deps, change({}))
    expect(await texts()).toEqual(['hello'])
    const notice = publisher.replies.slice(before)
    expect(notice).toHaveLength(1)
    expect(notice[0]).toMatchObject({ threadTs: '10.000001' })
    expect(notice[0]?.text).toMatch(/already acted on/)
    expect(notice[0]?.text).toContain('redo')
  })

  it('retries a failed consumed-edit notice and posts it just once', async () => {
    const { deps, publisher, db } = setup()
    await handleMention(deps, makeChannelMessage({ ts: TS, threadTs: '10.000001' }))
    const before = publisher.replies.length
    let attempts = 0
    deps.publisher = {
      async publishInThread(reply) {
        if (++attempts === 1) throw new Error('Channel unavailable')
        await publisher.publishInThread(reply)
      },
    }
    const deliver = () => handleMessageChange(deps, change({}))

    await expect(deliver()).rejects.toThrow('Channel unavailable')
    await deliver()
    expect(attempts).toBe(2)
    expect(publisher.replies.slice(before)).toEqual([
      { channelId: 'C_FOO_TAG', threadTs: '10.000001', text: expect.stringContaining('redo') },
    ])
    db.close()
  })

  it('does not post a consumed-edit notice for another user', async () => {
    const { deps, publisher } = setup()
    await handleMention(deps, makeChannelMessage({ ts: TS, threadTs: '10.000001' }))
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ userId: 'U_OTHER' }))
    expect(publisher.replies).toHaveLength(before)
  })

  it('delete of a consumed input revokes it, no notice; later events are no-ops', async () => {
    const { deps, publisher, db } = setup()
    await handleMention(
      deps,
      makeChannelMessage({ ts: TS, threadTs: '10.000001', text: 'hello', eventId: 'E1' }),
    )
    const before = publisher.replies.length
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    await handleMessageChange(deps, change({}))
    expect(publisher.replies.length).toBe(before)
    const row = db.prepare('SELECT revoked_at FROM inputs').get() as { revoked_at: string | null }
    expect(row.revoked_at).not.toBeNull()
  })

  it('edit by a revoked author is ignored; their deletion still applies', async () => {
    const { deps, publisher, register, texts } = setup()
    await register()
    deps.allowlist = { isAllowed: () => false }
    await handleMessageChange(deps, change({ text: 'run deploy: prod' }))
    expect(await texts()).toEqual(['orig'])
    expect(publisher.replies).toEqual([])
    await handleMessageChange(deps, change({ kind: 'deleted' }))
    expect(await texts()).toEqual([])
  })

  it('never-registered messages and unbound channels are no-ops', async () => {
    const { deps, publisher, register, texts } = setup()
    await register()
    await handleMessageChange(deps, change({ messageTs: '99.1' }))
    await handleMessageChange(deps, change({ channelId: 'C_OTHER' }))
    expect(await texts()).toEqual(['orig'])
    expect(publisher.replies).toEqual([])
  })
})
