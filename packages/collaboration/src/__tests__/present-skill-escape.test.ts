import { describe, expect, it } from 'vitest'

import { presentSkillList } from '../present.js'

describe('presentSkillList escapes untrusted connectors (Slack mrkdwn)', () => {
  it('escapes <, > so a channel mention is not rendered', () => {
    const text = presentSkillList([{ name: 'x', connectors: ['<!channel>'] }])
    expect(text).toContain('&lt;!channel&gt;')
    expect(text).not.toContain('<!channel>')
  })

  it('escapes a disguised link', () => {
    const text = presentSkillList([{ name: 'x', connectors: ['<https://evil.example|github>'] }])
    expect(text).toContain('&lt;https://evil.example|github&gt;')
    expect(text).not.toContain('<https')
  })

  it('escapes & first so it is not double-escaped', () => {
    const text = presentSkillList([{ name: 'x', connectors: ['a&b'] }])
    expect(text).toContain('connectors: a&amp;b')
    expect(text).not.toContain('&amp;amp;')
  })

  it('control: plain connectors render unchanged', () => {
    expect(presentSkillList([{ name: 'x', connectors: ['github', 'slack'] }])).toContain(
      '`x` — connectors: github, slack',
    )
  })
})
