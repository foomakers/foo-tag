import { describe, expect, it } from 'vitest'

import { presentSkillList } from '../present.js'

describe('presentSkillList escapes untrusted skill name (Slack mrkdwn)', () => {
  it('r2-g2-w1: a backtick name cannot expose a channel mention', () => {
    const text = presentSkillList([{ name: 'x` <!channel> `y', connectors: [] }])
    expect(text).toContain('&lt;!channel&gt;')
    expect(text).not.toContain('<!channel>')
  })

  it('r2-g2-w2: a disguised link in the name is escaped', () => {
    const text = presentSkillList([{ name: '<https://evil.example|github>', connectors: [] }])
    expect(text).toContain('&lt;https://evil.example|github&gt;')
    expect(text).not.toContain('<https')
  })

  it('r2-g2-b1: & in the name is escaped once', () => {
    const text = presentSkillList([{ name: 'a&b', connectors: [] }])
    expect(text).toContain('`a&amp;b`')
    expect(text).not.toContain('&amp;amp;')
  })

  it('r2-g2-i1: name and connectors are both escaped together', () => {
    const text = presentSkillList([{ name: '<!here>', connectors: ['<!channel>'] }])
    expect(text).toContain('`&lt;!here&gt;` — connectors: &lt;!channel&gt;')
    expect(text).not.toContain('<!')
  })

  it('r2-g2-c1: a plain name renders unchanged', () => {
    expect(presentSkillList([{ name: 'deploy', connectors: ['github'] }])).toBe(
      'Runnable skills:\n• `deploy` — connectors: github',
    )
  })
})
