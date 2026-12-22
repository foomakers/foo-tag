import { describe, expect, it } from 'vitest'
import { plainText, untrusted } from '@learnn/shared'

import { presentSkillList } from '../present.js'

describe('presentSkillList marks the untrusted skill name (rendered by the adapter)', () => {
  it.each(['x` <!channel> `y', '<https://evil.example|github>', 'a&b'])('marks %s', name => {
    expect(presentSkillList([{ name, connectors: [] }])).toContain(`\`${untrusted(name)}\``)
  })

  it('r2-g2-i1: name and connectors are both marked', () => {
    expect(presentSkillList([{ name: '<!here>', connectors: ['<!channel>'] }])).toContain(
      `\`${untrusted('<!here>')}\` — connectors: ${untrusted('<!channel>')}`,
    )
  })

  it('r2-g2-c1: a plain name reads unchanged', () => {
    expect(plainText(presentSkillList([{ name: 'deploy', connectors: ['github'] }]))).toBe(
      'Runnable skills:\n• `deploy` — connectors: github',
    )
  })
})
