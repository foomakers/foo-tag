import { describe, it, expect } from 'vitest'
import { plainText } from '@learnn/shared'
import * as present from '../present.js'
import * as collaboration from '../index.js'

// r5-6: base-sync merge 341d8fa dropped origin/main's skill presenters from present.ts.
describe('present.ts union of main and story presenters (r5-6)', () => {
  it('r5-6-w1 presentSkillUnavailable names the skill and says nothing ran', () => {
    const text = plainText(present.presentSkillUnavailable('deploy'))
    expect(text).toContain('`deploy`')
    expect(text).toContain("didn't run anything")
  })

  it('r5-6-w2 presentSkillList lists names and handles the empty list', () => {
    const skills = [
      { name: 'a', connectors: [] },
      { name: 'b', connectors: [] },
    ]
    expect(plainText(present.presentSkillList(skills))).toBe('Runnable skills:\n• `a`\n• `b`')
    expect(present.presentSkillList([])).toBe(
      'No runnable skills are available in this repository.',
    )
  })

  it('r5-6-w3 the collaboration barrel re-exports both skill presenters', () => {
    expect(collaboration.presentSkillUnavailable).toBe(present.presentSkillUnavailable)
    expect(collaboration.presentSkillList).toBe(present.presentSkillList)
  })

  it('r5-6-c1 the story stop/resume presenters are kept', () => {
    expect(typeof present.presentStopConfirmed).toBe('function')
    expect(typeof present.presentResumeConfirmed).toBe('function')
    expect(typeof collaboration.presentJobClosed).toBe('function')
  })
})
