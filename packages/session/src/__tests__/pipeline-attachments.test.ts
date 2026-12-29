import { describe, it, expect } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import { presentAttachmentsIgnored } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue } from '@learnn/connectors'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { FakeAnthropicClient, scriptCoordinator } from '../test-utils/index.js'

const logger = createLogger('silent')

function makeDeps(
  anthropic: FakeAnthropicClient,
  issues: BacklogIssue[] = [],
): {
  deps: MentionPipelineDeps
  publisher: FakeConversationPublisher
  backlog: FakeGitHubBacklogApi
} {
  const publisher = new FakeConversationPublisher()
  const backlog = new FakeGitHubBacklogApi({ issues })
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    backlog,
    logger,
  }
  return { deps, publisher, backlog }
}

describe('handleMention pipeline', () => {
  describe('attachments notice', () => {
    const answerable = () =>
      scriptCoordinator({
        verdict: { verdict: 'answerable', confidence: 'high' },
        answer: 'ok',
      })
    const notices = (p: FakeConversationPublisher) =>
      p.replies.filter(r => r.text === presentAttachmentsIgnored())

    it('posts the notice in-thread alongside the normal reply (AC-1)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeChannelMessage({ ts: '300.1', hasAttachments: true }))
      expect(notices(publisher)).toEqual([
        { channelId: 'C_FOO_TAG', threadTs: '300.1', text: presentAttachmentsIgnored() },
      ])
      expect(publisher.replies.some(r => r.text === 'ok')).toBe(true)
    })

    it('posts no notice without attachments (AC-2)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeChannelMessage({ ts: '301.1' }))
      expect(notices(publisher)).toHaveLength(0)
      expect(publisher.replies).toHaveLength(1)
    })

    it('posts exactly one notice per message, not per file (AC-3)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeChannelMessage({ ts: '302.1', hasAttachments: true }))
      expect(notices(publisher)).toHaveLength(1)
    })

    it('does not duplicate the notice on a re-delivered event (AC-4)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      const event = makeChannelMessage({ ts: '303.1', hasAttachments: true })
      await handleMention(deps, event)
      await handleMention(deps, event)
      expect(notices(publisher)).toHaveLength(1)
    })

    it('notices an attachment-only mention alongside the clarification (edge)', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeChannelMessage({ ts: '304.1', text: '', hasAttachments: true }))
      expect(notices(publisher)).toHaveLength(1)
    })

    it('posts no notice for a // note or an unbound channel', async () => {
      const { deps, publisher } = makeDeps(answerable())
      await handleMention(deps, makeChannelMessage({ text: '// x', hasAttachments: true }))
      await handleMention(deps, makeChannelMessage({ channelId: 'C_OTHER', hasAttachments: true }))
      expect(publisher.replies).toEqual([])
    })
  })
})
