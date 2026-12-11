import { describe, expect, it, vi } from 'vitest'
import { FakeSlackPublisher } from '@learnn/slack/test-utils'
import { renderMemoryProposal } from '@learnn/collaboration'
import { MemoryProposals } from '@learnn/execution'

const source = { channelId: 'C1', threadTs: '1700000000.123456', authorId: 'U1' }
const input = { target: 'AGENTS.md', change: 'Use UTC' }

describe('propose_memory', () => {
  it('only broadcasts a proposal in Slack, with trusted provenance and a human PR instruction', async () => {
    const slack = new FakeSlackPublisher()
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
    expect(slack.replies[0]?.text).toContain('<@U1>')
    expect(slack.replies[0]?.text).not.toContain('fake')
  })

  it('withholds invalid changes without consuming the thread', async () => {
    const slack = new FakeSlackPublisher()
    const tool = new MemoryProposals(slack, renderMemoryProposal)
    await expect(tool.propose(source, {})).resolves.toBe('withheld')
    expect(slack.replies).toHaveLength(0)
  })

  it('coalesces overlapping identical proposals from different authors, independently per thread and change', async () => {
    const slack = new FakeSlackPublisher()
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

  it('surfaces Slack failures to every waiting caller and allows a retry', async () => {
    const slack = new FakeSlackPublisher()
    vi.spyOn(slack, 'publishInThread').mockRejectedValueOnce(new Error('Slack unavailable'))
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
