import { git, type GitRunner } from './git-runner.js'
import { DEFAULT_SKILL_ROOTS, SKILL_MANIFEST, type RawSkill } from './skill-loader.js'
import {
  declaredLinearTeam,
  declaresGitHubTracker,
  validateSkills,
  type SkillSet,
} from './skill-validator.js'

const readAdoption = (runner: GitRunner, commit: string) =>
  git(runner, ['show', `${commit}:.pair/adoption/tech/way-of-working.md`]).catch(() => '')

/** Only regular manifests in the bound checkout at the exact revision the sandbox mounts. */
export async function checkoutSkills(
  repo: string,
  runner: GitRunner,
): Promise<{
  commit: string
  skills: SkillSet
  githubTracker: boolean
  linearTeam?: string | undefined
  adoption: string
}> {
  const origin = await git(runner, ['remote', 'get-url', 'origin'])
  const bound = /^(?:git@github\.com:|https:\/\/github\.com\/)([^/]+\/[^/]+?)(?:\.git)?$/i.exec(
    origin,
  )
  if (bound?.[1]?.toLowerCase() !== repo.toLowerCase()) {
    throw new Error('Checkout does not match the bound repository')
  }
  const commit = await git(runner, ['rev-parse', 'HEAD'])
  const tree = await git(runner, [
    'ls-tree',
    '-r',
    '-z',
    '--full-tree',
    commit,
    '--',
    ...DEFAULT_SKILL_ROOTS,
  ])
  const raw: RawSkill[] = []
  for (const entry of tree.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(entry)
    if (!match) continue
    const path = match[2]!
    const root = DEFAULT_SKILL_ROOTS.find(r => path.startsWith(`${r}/`))
    if (!root) continue
    const [dir, file, extra] = path.slice(root.length + 1).split('/')
    if (!dir || file !== SKILL_MANIFEST || extra !== undefined) continue
    const manifest = await git(runner, ['cat-file', 'blob', match[1]!])
    raw.push({ root, dir, path, manifest })
  }
  const adoption = await readAdoption(runner, commit)
  return {
    commit,
    skills: validateSkills(raw),
    githubTracker: declaresGitHubTracker(adoption),
    linearTeam: declaredLinearTeam(adoption),
    adoption,
  }
}
