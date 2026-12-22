import { describe, expect, it } from 'vitest'
import { plainText, untrusted } from '@learnn/shared'

import { presentSkillUnavailable } from '../present.js'

describe('presentSkillUnavailable marks the untrusted skill name (rendered by the adapter)', () => {
  it.each(['x`<!channel>`y', '<https://evil.example|github>', 'a&b'])('marks %s', name => {
    expect(presentSkillUnavailable(name)).toContain(`\`${untrusted(name)}\``)
  })

  it('r3-g1-c1: a plain name reads unchanged', () => {
    expect(plainText(presentSkillUnavailable('deploy'))).toBe(
      "Skill `deploy` isn't available in this repository, so I didn't run anything. Send `skills` to see what I can run.",
    )
  })
})
