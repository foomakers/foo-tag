import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, gitTransport, nodeGitRunner, type GitRunner } from './git-runner.js'
import { SKILL_MANIFEST } from './skill-loader.js'
import { declaredLinearTeam, declaresGitHubTracker, loadSkills } from './skill-validator.js'

/** Discover skills and pin the sandbox mount to the same commit, without following clone symlinks. */
export async function loadSkillSnapshot(url: string, runner: GitRunner = nodeGitRunner) {
  const dir = await mkdtemp(join(tmpdir(), 'learnn-skills-'))
  try {
    const transport = gitTransport(url, runner)
    const clone = await transport.run(['clone', '--bare', '--depth=1', '--', transport.url, dir])
    // Never log a clone URL or git stderr, which can include credentials.
    if (clone.exitCode !== 0) throw new Error('Cannot clone the bound repository for skills')
    const commit = await git(runner, ['rev-parse', 'HEAD'], dir)
    const branch = await git(runner, ['branch', '--show-current'], dir)
    const skills = await loadSkills({
      async listSkillDirs(root) {
        const paths = await git(
          runner,
          ['ls-tree', '-dz', '--name-only', commit, '--', root + '/'],
          dir,
        )
        return paths
          .split('\0')
          .filter(Boolean)
          .map(path => path.slice(root.length + 1))
      },
      async readManifest(root, name) {
        const result = await runner(['show', `${commit}:${root}/${name}/${SKILL_MANIFEST}`], dir)
        return result.exitCode === 0 ? result.stdout : null
      },
    })
    const adoption = await git(
      runner,
      ['show', `${commit}:.pair/adoption/tech/way-of-working.md`],
      dir,
    ).catch(() => '')
    return {
      commit,
      branch,
      skills,
      adoption,
      githubTracker: declaresGitHubTracker(adoption),
      linearTeam: declaredLinearTeam(adoption),
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
