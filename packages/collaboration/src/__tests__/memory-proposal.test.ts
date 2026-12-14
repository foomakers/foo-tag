import { describe, expect, it } from 'vitest'
import { renderMemoryProposal } from '../memory-proposal.js'

const source = { channelId: 'C1', threadTs: '1740000000.123456', authorId: 'U1' }

describe('repository memory proposal', () => {
  it.each(['AGENTS.md', '.pair/adoption/tech/team.md'])(
    'suggests a human PR to %s with attribution',
    target => {
      const text = renderMemoryProposal({ target, change: 'Use UTC for reports.' }, source)
      for (const part of [
        target,
        'Use UTC for reports.',
        'pull request',
        'U1',
        'C1',
        '1740000000123456',
      ]) {
        expect(text?.text).toContain(part)
      }
    },
  )

  it.each([
    undefined,
    {},
    'other.md',
    '.pair/adoption/',
    '.pair/adoption/../secrets',
    '.pair/adoption//test',
  ])('uses a generic location for %j', target => {
    const text = renderMemoryProposal({ target, change: 'Use UTC.' }, source)
    expect(text?.text).toContain('AGENTS.md or a file under .pair/adoption/')
    if (typeof target === 'string' && !'.pair/adoption/'.includes(target))
      expect(text?.text).not.toContain(target)
  })

  it.each([null, 'loose text', {}, { change: ' \n ' }, { change: 42 }, { change: 'a\0b' }])(
    'withholds malformed input %j',
    input => {
      expect(renderMemoryProposal(input, source)).toBeNull()
    },
  )

  it('keeps long suggestions and valid Unicode paths intact', () => {
    const target = '.pair/adoption/équipe/測試.md'
    const change = 'a'.repeat(3100)
    const result = renderMemoryProposal({ target, change }, source)
    expect(result?.text).toContain(target)
    expect(result?.text).toContain(change)
  })

  it('quotes Slack control sequences in the suggestion', () => {
    expect(renderMemoryProposal({ change: '<!channel> & wait' }, source)?.text).toContain(
      '&lt;!channel&gt; &amp; wait',
    )
  })
})
