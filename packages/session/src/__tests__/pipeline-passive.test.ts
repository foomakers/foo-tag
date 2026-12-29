import { describe, expect, it } from 'vitest'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  createLogger,
  type ChannelChange,
  type ChannelMessage,
  type DeliveredHistoryQuery,
  type InputCandidate,
} from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import {
  handleMention,
  handleMessageChange,
  retainPassiveInput,
  type MentionPipelineDeps,
} from '../pipeline.js'
import { scriptCoordinator } from '../test-utils/index.js'

const threadTs = '1700000000.000000'
const message = (n: number, overrides: Partial<ChannelMessage> = {}): ChannelMessage =>
  makeChannelMessage({
    threadTs,
    ts: `1700000000.${String(n).padStart(6, '0')}`,
    eventId: `E${n}`,
    text: `message ${n}`,
    userId: n % 2 === 0 ? 'U_OTHER' : 'U_HUMAN',
    addressed: false,
    ...overrides,
  })

const turn = ({ userId, text }: ChannelMessage) => ({ authorId: userId, text })

const change = (event: ChannelMessage, overrides: Partial<ChannelChange>): ChannelChange => ({
  kind: 'edited',
  teamId: event.teamId,
  channelId: event.channelId,
  userId: event.userId,
  eventId: `change-${event.eventId}`,
  threadTs,
  messageTs: event.ts,
  ...overrides,
})

function setup(inputs = new SqliteInputStore(openTestDb())) {
  const grants = new Set(['U_HUMAN', 'U_OTHER', 'U_REVOKED'])
  const anthropic = scriptCoordinator({
    verdict: { verdict: 'answerable', confidence: 'high' },
    answer: 'ok',
  })
  const publisher = new FakeConversationPublisher()
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: async (_channel, user) => grants.has(user) },
    inputs,
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
  }
  return { deps, grants, anthropic, publisher }
}

async function seed(deps: MentionPipelineDeps, event: ChannelMessage, passive = false) {
  const { teamId, channelId, eventId, text, userId, ts } = event
  const input = {
    teamId,
    channelId,
    eventId,
    threadTs,
    text,
    authorId: userId,
    eventTs: ts,
    passive,
  }
  await deps.inputs.register(input)
  await deps.inputs.markProcessed(event)
}

class FailingInputStore extends SqliteInputStore {
  constructor(private readonly fault: 'claim' | 'history' | 'policy') {
    super(openTestDb())
  }

  override async register(input: InputCandidate) {
    if (this.fault === 'claim') throw new Error('claim unavailable')
    return super.register(input)
  }

  override readDeliveredHistory(query: DeliveredHistoryQuery) {
    if (this.fault === 'history') throw new Error('history unavailable')
    return super.readDeliveredHistory(query)
  }
}

describe('passive Slack context', () => {
  it('takes ten preceding authorized turns after filtering, in send order', async () => {
    const { deps, grants, anthropic, publisher } = setup()
    const people = Array.from({ length: 11 }, (_, i) => message(i + 1))
    for (const n of [1, 2, 4, 3, 5, 6, 7, 8, 9, 10, 11]) {
      await retainPassiveInput(deps, message(n))
    }
    await retainPassiveInput(deps, message(12, { userId: 'U_REVOKED' }))
    grants.delete('U_REVOKED')
    for (const event of [
      message(13, { text: '// internal note' }),
      message(14, { text: 'stop' }),
      message(15, { text: 'close' }),
      message(16, { text: 'status' }),
      message(17, { text: '   ' }),
      message(18, { userId: '' }),
    ]) {
      await seed(deps, event)
    }
    await retainPassiveInput(deps, message(21))
    const current = message(20)
    expect(await retainPassiveInput(deps, current)).toEqual({
      current: turn(current),
      prior: people.slice(1).map(turn),
    })
    expect(await retainPassiveInput(deps, current)).toBeUndefined()
    expect(anthropic.prompts).toEqual([])
    expect(publisher.replies).toEqual([])
  })

  it('applies passive edits and deletions silently while retaining the original author', async () => {
    const { deps, anthropic, publisher } = setup()
    const deleted = message(1)
    const revised = message(2)
    const note = message(3)
    for (const event of [deleted, revised, note]) await retainPassiveInput(deps, event)

    await handleMessageChange(deps, change(deleted, { kind: 'deleted' }))
    await handleMessageChange(deps, change(revised, { text: 'new information', editedTs: '20.0' }))
    await handleMessageChange(deps, change(note, { text: '// private note', editedTs: '21.0' }))

    const current = message(4)
    expect(await retainPassiveInput(deps, current)).toEqual({
      current: turn(current),
      prior: [{ authorId: revised.userId, text: 'new information' }],
    })
    expect(await retainPassiveInput(deps, deleted)).toBeUndefined()
    expect(anthropic.prompts).toEqual([])
    expect(publisher.replies).toEqual([])
  })

  it.each(['claim', 'history', 'policy'] as const)(
    'returns no context when %s fails',
    async fault => {
      const { deps, anthropic, publisher } = setup(new FailingInputStore(fault))
      const prior = message(1)
      if (fault === 'policy') {
        await seed(deps, prior, true)
        deps.allowlist = {
          async isAllowed(_channel, userId) {
            if (userId === prior.userId) throw new Error('policy unavailable')
            return true
          },
        }
      }

      await expect(retainPassiveInput(deps, message(2))).resolves.toBeUndefined()
      expect(anthropic.prompts).toEqual([])
      expect(publisher.replies).toEqual([])
      expect(await deps.inputs.count()).toBe(fault === 'claim' ? 0 : fault === 'history' ? 1 : 2)
    },
  )

  it('keeps passive turns outside the direct answer prompt and preserves direct history', async () => {
    const { deps, anthropic } = setup()
    await seed(deps, message(1, { text: 'ordinary private exchange' }), true)
    await seed(deps, message(2, { text: 'earlier direct question' }))
    await handleMention(deps, message(3, { text: 'direct question', addressed: true }))

    expect(anthropic.prompts.at(-1)).toContain('<@U_OTHER>: earlier direct question')
    expect(anthropic.prompts.at(-1)).not.toContain('ordinary private exchange')
  })
})
