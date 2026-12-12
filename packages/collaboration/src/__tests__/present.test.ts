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
