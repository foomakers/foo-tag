import { describe, it, expect } from 'vitest'
import {
  presentAnswer,
  presentError,
  presentUnauthorized,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  presentSessionOpenFailed,
  presentSessionNotReady,
  presentStreamInterrupted,
  presentAttachmentsIgnored,
  presentSkillList,
  presentStatus,
  presentBudgetBlock,
} from '../present.js'

describe('presentation', () => {
  it('explains that access to the bot is denied in this channel', () => {
    expect(presentUnauthorized()).toMatch(/non (sei autorizzat|hai accesso).*canale/i)
  })

  it('trims the generated answer', () => {
    expect(presentAnswer('  hello  ')).toBe('hello')
  })

  it('surfaces a config-named error without leaking internals', () => {
    const msg = presentError('learnn-tag')
    expect(msg).toContain('learnn-tag')
    expect(msg).not.toContain('Error')
  })

  it('names the deferred work and states nothing was created in a sandbox-needed reply', () => {
    const msg = presentSandboxNeeded('running a repository skill')
    expect(msg).toContain('running a repository skill')
    expect(msg).toContain("haven't created one")
  })

  it('combines the read-only answer with the deferred part for a mixed reply', () => {
    const msg = presentMixed('  the README  ', 'open a PR')
    expect(msg).toContain('the README')
    expect(msg).toContain('open a PR')
    expect(msg).not.toMatch(/ {2}the README/)
  })

  it('asks for more detail in a clarification reply', () => {
    expect(presentClarification('learnn-tag')).toContain('learnn-tag')
  })

  it('surfaces a session-open failure with its detail and states nothing is running', () => {
    const msg = presentSessionOpenFailed('beta API error')
    expect(msg).toContain('beta API error')
    expect(msg.toLowerCase()).toContain('nothing is running')
  })

  it('gives a clear not-ready notice', () => {
    expect(presentSessionNotReady().toLowerCase()).toContain("isn't ready".toLowerCase())
  })

  it('surfaces a stream interruption and states it was not resumed', () => {
    expect(presentStreamInterrupted().toLowerCase()).toContain('interrupted')
  })

  it('states attachments are ignored', () => {
    expect(presentAttachmentsIgnored().toLowerCase()).toContain('ignoring')
  })
})

describe('presentStatus (AC-1, AC-2)', () => {
  it('shows repo, channel, pending count and cost as not yet tracked', () => {
    const text = presentStatus({ repo: 'learnn/tag', channelId: 'C1', pending: 0 })
    expect(text).toContain('learnn/tag')
    expect(text).toContain('C1')
    expect(text).toContain('Pending inputs: 0')
    expect(text).toContain('Cost: not tracked yet (0)')
  })
})

describe('budget presentation (AC1, AC4)', () => {
  it('AC1: the block message names the budget cause and is distinct', () => {
    const text = presentBudgetBlock({ reason: 'run budget limit would be exceeded' })
    expect(text).toContain('Budget block')
    expect(text).toContain('run budget limit would be exceeded')
  })
  it('AC4: status shows budget used per run/job/day and current blocks', () => {
    const text = presentStatus({
      repo: 'r',
      channelId: 'C1',
      pending: 0,
      budget: {
        used: { run: 1_500_000, job: 2_000_000, day: 3_250_000 },
        limits: { run: 5_000_000, day: 50_000_000 },
        blocks: [{ scope: 'run:r1', reason: 'run budget limit would be exceeded' }],
      },
    })
    expect(text).toContain('run $1.50 / $5.00')
    expect(text).toContain('job $2.00')
    expect(text).toContain('day $3.25 / $50.00')
    expect(text).toContain('run:r1')
    expect(text).not.toContain('not tracked')
  })
  it('AC4: no blocks reads as none', () => {
    const text = presentStatus({
      repo: 'r',
      channelId: 'C',
      pending: 0,
      budget: { used: { run: 0, job: 0, day: 0 }, limits: {}, blocks: [] },
    })
    expect(text).toContain('Budget blocks: none')
  })
})

describe('presentSkillList connectors (AC-3)', () => {
  it('lists each skill with its declared connectors', () => {
    const text = presentSkillList([
      { name: 'refine', connectors: ['github', 'slack'] },
      { name: 'deploy', connectors: [] },
    ])
    expect(text).toContain('`refine` — connectors: github, slack')
    expect(text).toContain('`deploy`')
    expect(text).not.toContain('`deploy` —')
  })

  it('returns the none-available notice when empty', () => {
    expect(presentSkillList([])).toContain('No runnable skills')
  })
})
