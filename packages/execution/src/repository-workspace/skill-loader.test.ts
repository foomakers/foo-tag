import { describe, it, expect } from 'vitest'
import { loadCloneSkills, DEFAULT_SKILL_ROOTS } from './skill-loader.js'
import { InMemoryCloneSkillReader } from '../test-utils/in-memory-skill-reader.js'

const manifest = (name: string): string =>
  `---\nname: ${name}\ndescription: the ${name} skill\n---\nbody`

describe('loadCloneSkills (AC-4: clone-only discovery)', () => {
  it('returns the skills found under the clone skill roots', async () => {
    const reader = new InMemoryCloneSkillReader({
      '.agents/skills': { refine: manifest('refine'), deploy: manifest('deploy') },
    })

    const skills = await loadCloneSkills(reader)

    expect(skills.map(s => s.dir).sort()).toEqual(['deploy', 'refine'])
    expect(skills.find(s => s.dir === 'refine')?.path).toBe('.agents/skills/refine/SKILL.md')
    expect(skills.find(s => s.dir === 'refine')?.manifest).toContain('name: refine')
  })

  it('reads from both default roots, in precedence order', async () => {
    const reader = new InMemoryCloneSkillReader({
      '.agents/skills': { a: manifest('a') },
      '.claude/skills': { b: manifest('b') },
    })

    const skills = await loadCloneSkills(reader)

    expect(skills.map(s => s.root)).toEqual(['.agents/skills', '.claude/skills'])
    expect(DEFAULT_SKILL_ROOTS).toEqual(['.agents/skills', '.claude/skills'])
  })

  it('returns an empty set when the clone carries no skill roots', async () => {
    const reader = new InMemoryCloneSkillReader({})

    expect(await loadCloneSkills(reader)).toEqual([])
  })

  it('never discovers skills outside the given clone roots (AC-4)', async () => {
    // A skill present in a home/global root the reader does not expose is invisible.
    const reader = new InMemoryCloneSkillReader({
      '.agents/skills': { local: manifest('local') },
      // '/Users/someone/.agents/skills' and other repos are simply not in the layout.
    })

    const skills = await loadCloneSkills(reader, ['.agents/skills'])

    expect(skills.map(s => s.dir)).toEqual(['local'])
  })

  it('surfaces a skill directory with no manifest as a null manifest', async () => {
    const reader = new InMemoryCloneSkillReader({
      '.agents/skills': { broken: null },
    })

    const [skill] = await loadCloneSkills(reader)

    expect(skill.dir).toBe('broken')
    expect(skill.manifest).toBeNull()
  })
})
