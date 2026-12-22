import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  renderMemoryProposal,
  runPublishLedgerMigration,
  SqlitePublishLedger,
} from '@learnn/collaboration'
import { FakeConversationPublisher } from '@learnn/shared/test-utils'
import { mention } from '@learnn/shared'
import { openTestDb } from '@learnn/storage-sqlite'
import { MemoryProposals } from '@learnn/execution'

const source = { channelId: 'C1', threadTs: '1700000000.123456', authorId: 'U1' }
const input = { target: 'AGENTS.md', change: 'Use UTC' }

describe('propose_memory', () => {
  it('only broadcasts a proposal in Slack, with trusted provenance and a human PR instruction', async () => {
    const slack = new FakeConversationPublisher()
    const tool = new MemoryProposals(slack, renderMemoryProposal)
    await expect(
      tool.propose(source, { ...input, authorId: 'fake', channelId: 'wrong' }),
    ).resolves.toBe('posted')
    expect(slack.replies).toEqual([
      {
        channelId: 'C1',
        threadTs: source.threadTs,
        broadcast: true,
        text: expect.stringContaining('pull request'),
      },
    ])
    expect(slack.replies[0]?.text).toContain(mention('U1'))
    expect(slack.replies[0]?.text).not.toContain('fake')
  })

  it('leaves both target files for a human to change through a PR', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'memory-'))
    const cwd = process.cwd()
    try {
      process.chdir(repo)
      mkdirSync('.pair/adoption', { recursive: true })
      const slack = new FakeConversationPublisher()
      const tool = new MemoryProposals(slack, renderMemoryProposal)
      for (const target of ['AGENTS.md', '.pair/adoption/team.md']) {
        writeFileSync(target, 'Existing instructions.')
        await expect(tool.propose(source, { target, change: 'Use UTC' })).resolves.toBe('posted')
        expect(readFileSync(target, 'utf8')).toBe('Existing instructions.')
      }
      expect(slack.replies).toHaveLength(2)
    } finally {
      process.chdir(cwd)
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('withholds invalid changes without consuming the thread', async () => {
    const slack = new FakeConversationPublisher()
    const tool = new MemoryProposals(slack, renderMemoryProposal)
    await expect(tool.propose(source, {})).resolves.toBe('withheld')
    expect(slack.replies).toHaveLength(0)
  })

  it('coalesces overlapping identical proposals from different authors, independently per thread and change', async () => {
    const slack = new FakeConversationPublisher()
    const tool = new MemoryProposals(slack, renderMemoryProposal)
    await Promise.all([
      tool.propose(source, input),
      tool.propose({ ...source, authorId: 'U2' }, input),
    ])
    await expect(tool.propose(source, input)).resolves.toBe('duplicate')
    await tool.propose({ ...source, threadTs: '777.1' }, input)
    await tool.propose(source, { ...input, change: 'Use ISO dates' })
    expect(slack.replies.map(r => r.threadTs)).toEqual([source.threadTs, '777.1', source.threadTs])
  })

  it('does not repost an identical proposal after a restart', async () => {
    const db = openTestDb()
    runPublishLedgerMigration(db)
    const slack = new FakeConversationPublisher()
    const first = new MemoryProposals(slack, renderMemoryProposal, new SqlitePublishLedger(db))
    await expect(first.propose(source, input)).resolves.toBe('posted')
    const restarted = new MemoryProposals(slack, renderMemoryProposal, new SqlitePublishLedger(db))
    await expect(restarted.propose(source, input)).resolves.toBe('duplicate')
    expect(slack.replies).toHaveLength(1)
  })

  it('surfaces Slack failures to every waiting caller and allows a retry', async () => {
    const slack = new FakeConversationPublisher()
    slack.nextError = new Error('Slack unavailable')
    const tool = new MemoryProposals(slack, renderMemoryProposal)
    const calls = await Promise.allSettled([
      tool.propose(source, input),
      tool.propose(source, input),
    ])
    expect(calls.map(c => c.status)).toEqual(['rejected', 'rejected'])
    expect(calls[0]).toMatchObject({ reason: new Error('Slack unavailable') })
    await expect(tool.propose(source, input)).resolves.toBe('posted')
    expect(slack.replies).toHaveLength(1)
  })
})
