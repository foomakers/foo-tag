import { describe, it, expect } from 'vitest'
import { plainText } from '@learnn/shared'
import {
  presentRestore,
  presentIdleSandboxStopped,
  presentAnswer,
  presentUncertainOperations,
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
  it('confirms an idle stop without claiming a patch outcome', () => {
    const text = presentIdleSandboxStopped()
    expect(text).toMatch(/stopped the idle sandbox/i)
    expect(text).not.toMatch(/gone|lost|saved|deleted/i)
  })

  it('explains that access to the bot is denied in this channel', () => {
    expect(presentUnauthorized()).toMatch(/non (sei autorizzat|hai accesso).*canale/i)
  })

  it('trims the generated answer', () => {
    expect(presentAnswer('  hello  ')).toBe('hello')
  })

  it('surfaces a config-named error without leaking internals', () => {
    const msg = presentError('foo-tag')
    expect(msg).toContain('foo-tag')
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
    expect(presentClarification('foo-tag')).toContain('foo-tag')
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
  it('a month block names the provider and the reset date, not midnight', () => {
    const reason =
      'monthly cap for provider openai would be exceeded, resets on 2027-01-01 (Europe/Rome)'
    const text = presentBudgetBlock({ reason, binding: 'month' })
    expect(text).toContain(reason)
    expect(text).toContain('The request was not sent to the model.')
    expect(text).not.toContain('midnight')
    expect(presentBudgetBlock({ reason: 'x', binding: 'day' })).toContain('midnight')
  })
  it('shows the month spend and cap of a capped provider', () => {
    const budget = { used: { run: 0, job: 0, day: 0 }, limits: {}, blocks: [] }
    const month = { provider: 'openai', used: 1_500_000, cap: 20_000_000 }
    const view = { repo: 'r', channelId: 'C', pending: 0 }
    expect(presentStatus({ ...view, budget: { ...budget, month } })).toContain(
      'month (openai) $1.50 / $20.00',
    )
    expect(presentStatus({ ...view, budget })).not.toContain('month')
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
    const text = plainText(
      presentSkillList([
        { name: 'refine', connectors: ['github', 'slack'] },
        { name: 'deploy', connectors: [] },
      ]),
    )
    expect(text).toContain('`refine` — connectors: github, slack')
    expect(text).toContain('`deploy`')
    expect(text).not.toContain('`deploy` —')
  })

  it('returns the none-available notice when empty', () => {
    expect(presentSkillList([])).toContain('No runnable skills')
  })
})

describe('presentUncertainOperations', () => {
  it('empty list says so', () => {
    expect(presentUncertainOperations([])).toBe('No uncertain operations.')
  })
  it('lists id, type and the resolution path (keyed → retry or link; key-less → link only)', () => {
    const out = plainText(
      presentUncertainOperations([
        { id: 4, type: 'github.issue.create', keyed: true },
        { id: 7, type: 'slack.post', keyed: false },
      ]),
    )
    expect(out).toContain('2 uncertain operations')
    expect(out).toContain(
      '#4 `github.issue.create` — `agent op 4 retry` or `agent op 4 link <external-ref>`',
    )
    expect(out).toContain(
      '#7 `slack.post` — `agent op 7 link <external-ref>` (no idempotency key: link only)',
    )
    expect(out).not.toContain('agent op 7 retry')
  })
  it('never suggests link for a write whose tool has no lookup', () => {
    const op = { type: 'crm.note', unverifiable: true }
    const out = plainText(
      presentUncertainOperations([
        { ...op, id: 4, keyed: true },
        { ...op, id: 7, keyed: false },
      ]),
    )
    expect(out).toContain('#4 `crm.note` — `agent op 4 retry` (no lookup)')
    expect(out).toContain('#7 `crm.note` — no lookup: check by hand')
    expect(out).not.toMatch(/\blink\b/)
  })
  it('status view includes the block only when there are uncertain ops', () => {
    const base = { repo: 'o/r', channelId: 'C1', pending: 0 }
    expect(presentStatus(base)).not.toContain('uncertain')
    expect(presentStatus({ ...base, uncertain: [] })).not.toContain('uncertain')
    expect(presentStatus({ ...base, uncertain: [{ id: 1, type: 't', keyed: true }] })).toContain(
      '1 uncertain operation —',
    )
  })
})

describe('presentRestore (#165)', () => {
  it('names each state in one line, and nothing for the same pi sandbox', () => {
    expect(presentRestore({ state: 'same-sandbox' })).toBeUndefined()
    expect(presentRestore({ state: 'same-session' })).toMatch(/^Session resumed[^\n]*$/)
    const commit = '0123456789abcdef0123456789abcdef01234567'
    expect(presentRestore({ state: 'new-sandbox', commit })).toMatch(
      /^New sandbox at commit `0123456`[^\n]*not saved[^\n]*$/,
    )
  })
})
