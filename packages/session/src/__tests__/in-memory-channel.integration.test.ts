import { describe, expect, it } from 'vitest'
import { boundChannel, makeTestConfig } from '@learnn/shared/test-utils'
import { openTestDb } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import {
  runAllowlistMigration,
  SqliteAllowlistStore,
  SqliteInputStore,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import {
  FakeSkillExecutor,
  InMemoryChannel,
  scriptCoordinator,
  testAdmission,
} from '../test-utils/index.js'

async function wire() {
  const held: { admission?: Awaited<ReturnType<typeof testAdmission>> } = {}
  const db = openTestDb()
  const config = makeTestConfig({ commandAllowlist: ['U_HUMAN'] })
  runAllowlistMigration(db)
  const allowlist = new SqliteAllowlistStore(db)
  allowlist.add(boundChannel(config).channelId, 'U_HUMAN', 'allowlist')
  const executor = new FakeSkillExecutor()
  const deps = {
    config,
    allowlist,
    inputs: new SqliteInputStore(db),
    anthropic: scriptCoordinator({
      verdict: { verdict: 'answerable', confidence: 'high' },
      answer: 'the answer',
    }),
    backlog: new FakeGitHubBacklogApi(),
    logger: createLogger('silent'),
    commands: {
      skills: {
        runnable: [
          {
            name: 'refine',
            path: '.agents/skills/refine/SKILL.md',
            frontmatter: { name: 'refine', description: 'Refine', connectors: [], levels: [] },
          },
        ],
        errors: [],
      },
      get admission() {
        return held.admission
      },
    },
  } as Omit<MentionPipelineDeps, 'publisher'>
  const channel: InMemoryChannel = new InMemoryChannel(message =>
    handleMention({ ...deps, publisher: channel.publisher }, message),
  )
  held.admission = await testAdmission(channel.publisher, executor)
  return { channel, executor }
}

describe('conversation without a chat client (in-memory adapter)', () => {
  it('answers a mention in its thread', async () => {
    const { channel } = await wire()
    await channel.deliver({ ts: '10.1', text: 'what is up?' })
    expect(channel.publisher.replies).toEqual([
      { channelId: 'C_LEARNN_TAG', threadTs: '10.1', text: 'the answer' },
    ])
  })

  it('replies in the thread root when the message is a thread reply', async () => {
    const { channel } = await wire()
    await channel.deliver({ ts: '10.2', threadTs: '10.1', eventId: 'Ev2', text: 'and then?' })
    expect(channel.publisher.replies).toMatchObject([{ threadTs: '10.1', text: 'the answer' }])
  })

  it('runs a skill command', async () => {
    const { channel, executor } = await wire()
    await channel.deliver({ text: 'run refine: #21' })
    expect(executor.invocations).toMatchObject([{ skill: 'refine', input: '#21' }])
    expect(channel.publisher.replies).toMatchObject([{ text: 'ran refine with: #21' }])
  })

  it('collapses a redelivered event to one reply', async () => {
    const { channel } = await wire()
    await channel.deliver({ ts: '11.1' })
    await channel.deliver({ ts: '11.1' })
    expect(channel.publisher.replies).toHaveLength(1)
  })
})
