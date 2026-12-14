import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { git, nodeGitRunner } from './git-runner.js'
import { loadSkillSnapshot } from './skill-snapshot.js'

it('r1-1 pins only validated skills from the bound repository', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'test-skills-'))
  const run = (...args: string[]) => git(nodeGitRunner, args, dir)
  try {
    await run('init', '-b', 'trunk')
    const root = join(dir, '.agents/skills')
    await mkdir(join(root, 'refine'), { recursive: true })
    await writeFile(join(root, 'refine/SKILL.md'), '---\nname: refine\ndescription: refine\n---\n')
    await mkdir(join(root, 'broken'))
    await writeFile(join(root, 'broken/SKILL.md'), 'invalid')
    await symlink('refine', join(root, 'alias'))
    await run('add', '.')
    await run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'skills')
    const head = await run('rev-parse', 'HEAD')
    await writeFile(join(root, 'refine/SKILL.md'), 'uncommitted')
    const { commit, branch, skills } = await loadSkillSnapshot(dir)
    expect(commit).toBe(head)
    expect(branch).toBe('trunk')
    expect(skills.runnable.map(s => s.name)).toEqual(['refine'])
    expect(skills.errors.map(e => e.skill)).toEqual(['broken'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
