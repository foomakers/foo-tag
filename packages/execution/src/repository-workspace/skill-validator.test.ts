import { describe, it, expect } from 'vitest'
import { declaredLinearTeam, validateSkills } from './skill-validator.js'
import { loadCloneSkills } from './skill-loader.js'
import { InMemoryCloneSkillReader } from '../test-utils/in-memory-skill-reader.js'

const valid = (name: string, extra = ''): string =>
  `---\nname: ${name}\ndescription: the ${name} skill\n${extra}---\nbody`

async function load(layout: Record<string, Record<string, string | null>>) {
  return validateSkills(await loadCloneSkills(new InMemoryCloneSkillReader(layout)))
}

describe('validateSkills (AC-2: invalid excluded with a named error)', () => {
  it('admits a valid skill to the runnable set', async () => {
    const set = await load({ '.agents/skills': { refine: valid('refine') } })

    expect(set.errors).toEqual([])
    expect(set.runnable).toHaveLength(1)
    expect(set.runnable[0]).toMatchObject({
      name: 'refine',
      path: '.agents/skills/refine/SKILL.md',
      frontmatter: { name: 'refine', description: 'the refine skill' },
    })
  })

  it('carries declared connectors and levels through for the grant boundary', async () => {
    const set = await load({
      '.agents/skills': {
        deploy: valid('deploy', 'connectors: [github, slack]\nlevels: [write]\n'),
      },
    })

    expect(set.runnable[0].frontmatter.connectors).toEqual(['github', 'slack'])
    expect(set.runnable[0].frontmatter.levels).toEqual(['write'])
  })

  it('excludes a skill with no manifest, naming it (AC-2)', async () => {
    const set = await load({ '.agents/skills': { broken: null } })

    expect(set.runnable).toEqual([])
    expect(set.errors).toEqual([
      {
        skill: 'broken',
        path: '.agents/skills/broken/SKILL.md',
        reason: expect.stringContaining('missing SKILL.md'),
      },
    ])
  })

  it('excludes a skill whose frontmatter block is malformed (AC-2)', async () => {
    const set = await load({ '.agents/skills': { nofm: 'no frontmatter here\njust text' } })

    expect(set.runnable).toEqual([])
    expect(set.errors[0]).toMatchObject({
      skill: 'nofm',
      reason: expect.stringContaining('frontmatter'),
    })
  })

  it('excludes a skill missing a name', async () => {
    const set = await load({ '.agents/skills': { x: '---\ndescription: no name\n---\nbody' } })

    expect(set.runnable).toEqual([])
    expect(set.errors[0].reason).toContain('name')
  })

  it('excludes a skill missing a description', async () => {
    const set = await load({ '.agents/skills': { x: '---\nname: x\n---\nbody' } })

    expect(set.runnable).toEqual([])
    expect(set.errors[0]).toMatchObject({
      skill: 'x',
      reason: expect.stringContaining('description'),
    })
  })

  it('reports a name collision across skill dirs and runs neither (collision edge)', async () => {
    const set = await load({
      '.agents/skills': { dup: valid('refine') },
      '.claude/skills': { other: valid('refine') },
    })

    expect(set.runnable).toEqual([])
    expect(set.errors).toHaveLength(1)
    expect(set.errors[0]).toMatchObject({
      skill: 'refine',
      reason: expect.stringContaining('ambiguous'),
    })
  })

  it('keeps the valid skills when one sibling is invalid', async () => {
    const set = await load({
      '.agents/skills': { good: valid('good'), bad: null },
    })

    expect(set.runnable.map(s => s.name)).toEqual(['good'])
    expect(set.errors.map(e => e.skill)).toEqual(['bad'])
  })
})

describe('declaredLinearTeam', () => {
  const doc = (line: string) => `# W\n\n## Project Management\n\n${line}\n\n## Other\n`
  it('reads the team key of a declared Linear tracker', () => {
    expect(declaredLinearTeam(doc('- Linear is adopted for project management. Team `ENG`.'))).toBe(
      'ENG',
    )
    expect(declaredLinearTeam(doc('- Linear is adopted for project management, team: OPS'))).toBe(
      'OPS',
    )
  })
  it('is undefined without a Linear declaration or a team', () => {
    expect(
      declaredLinearTeam(doc('- GitHub Projects is adopted for project management.')),
    ).toBeUndefined()
    expect(declaredLinearTeam(doc('- Linear is adopted for project management.'))).toBeUndefined()
    expect(
      declaredLinearTeam('- Linear is adopted for project management. Team ENG'),
    ).toBeUndefined()
  })
})
