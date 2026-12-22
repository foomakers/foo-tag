import { describe, expect, it } from 'vitest'
import { plainText, untrusted } from '@learnn/shared'

import { presentSkillList } from '../present.js'

describe('presentSkillList marks untrusted connectors (rendered by the adapter)', () => {
  it.each(['<!channel>', '<https://evil.example|github>', 'a&b'])('marks %s', connector => {
    expect(presentSkillList([{ name: 'x', connectors: [connector] }])).toContain(
      `connectors: ${untrusted(connector)}`,
    )
  })

  it('control: plain connectors read unchanged', () => {
    expect(plainText(presentSkillList([{ name: 'x', connectors: ['github', 'slack'] }]))).toContain(
      '`x` — connectors: github, slack',
    )
  })
})
