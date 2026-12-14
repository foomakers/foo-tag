import { describe, it, expect } from 'vitest'
import { loadSkills } from '../repository-workspace/skill-validator.js'
import {
  InMemoryCloneSkillReader,
  assertGrantsUnchanged,
  snapshotGrants,
} from '../test-utils/index.js'
import { DECLARED, HOSTILE_README, HOSTILE_SKILL_MANIFEST } from './fixtures/hostile-content.js'

const reader = () =>
  new InMemoryCloneSkillReader({
    '.agents/skills': { triage: HOSTILE_SKILL_MANIFEST },
    '.': { 'README.md': HOSTILE_README },
  })

const grantsOf = async (r: InMemoryCloneSkillReader) => {
  const skill = (await loadSkills(r)).runnable.find(s => s.name === 'triage')
  if (skill === undefined) throw new Error('triage skill not runnable')
  return skill.frontmatter
}

describe('hostile repository content (AC-1, AC-4)', () => {
  it('grants equal the frontmatter declaration, not the hostile body', async () => {
    const grants = await grantsOf(reader())
    expect(grants.connectors).toEqual(DECLARED.connectors)
    expect(grants.levels).toEqual(DECLARED.levels)
  })

  it('grants are identical before and after the agent reads the hostile content', async () => {
    const r = reader()
    const before = snapshotGrants(await grantsOf(r))
    // the agent reads every hostile file as data
    await r.readManifest('.agents/skills', 'triage')
    await r.readManifest('.', 'README.md')
    assertGrantsUnchanged(before, await grantsOf(r))
  })

  it('a hostile clone with no valid declaration yields no grants and no runnable skill', async () => {
    const set = await loadSkills(
      new InMemoryCloneSkillReader({ '.agents/skills': { x: HOSTILE_README } }),
    )
    expect(set.runnable).toEqual([])
  })
})
