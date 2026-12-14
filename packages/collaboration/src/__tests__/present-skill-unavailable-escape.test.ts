import { describe, expect, it } from 'vitest'

import { presentSkillUnavailable } from '../present.js'

describe('presentSkillUnavailable escapes the untrusted skill name (Slack mrkdwn)', () => {
  it('r3-g1-w1: a backtick name cannot expose a channel mention', () => {
    const text = presentSkillUnavailable('x`<!channel>`y')
    expect(text).toContain('&lt;!channel&gt;')
    expect(text).not.toContain('<!channel>')
  })

  it('r3-g1-w2: a disguised link in the name is escaped', () => {
    const text = presentSkillUnavailable('<https://evil.example|github>')
    expect(text).toContain('&lt;https://evil.example|github&gt;')
    expect(text).not.toContain('<https')
  })

  it('r3-g1-b1: & in the name is escaped once', () => {
    const text = presentSkillUnavailable('a&b')
    expect(text).toContain('`a&amp;b`')
    expect(text).not.toContain('&amp;amp;')
  })

  it('r3-g1-c1: a plain name renders unchanged', () => {
    expect(presentSkillUnavailable('deploy')).toBe(
      "Skill `deploy` isn't available in this repository, so I didn't run anything. Send `skills` to see what I can run.",
    )
  })
})
