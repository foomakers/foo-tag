import { randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { SkillFile } from '../repository-workspace/marketplace.js'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'

export interface PluginCopy {
  /** Host directory, outside the clone; the provider removes it with the job. */
  readonly dir: string
  readonly ready: readonly PluginSkill[]
  /** Not readable at the pin. */
  readonly leftOut: readonly PluginSkill[]
}

export type CopyPlugins = (skills: readonly PluginSkill[], mounted?: string) => Promise<PluginCopy>

interface PluginCopyOptions {
  /** Host dir under which each job gets its own copy. */
  readonly root: string
  /** Reads skill directories of a marketplace at a commit. */
  readonly filesAt: (repo: string, commit: string) => Promise<(dir: string) => Promise<SkillFile[]>>
}

/** Where a skill sits in the copy, and in the container under its mount. */
export const pluginSkillPath = ({ repo, dir }: PluginSkill): string => `${repo}/${dir}`

/** The container user is not the owner: the modes cannot depend on the service's umask. */
async function makeDir(root: string, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  for (let path = dir; path.startsWith(root); path = dirname(path)) await chmod(path, 0o755)
}

async function write(root: string, target: string, files: readonly SkillFile[]): Promise<void> {
  const paths = files.map(file => resolve(target, file.path))
  if (!paths.every(path => path.startsWith(target + sep)))
    throw new Error('Plugin file outside its skill')
  for (const [i, { content, executable }] of files.entries()) {
    const path = paths[i]!
    await makeDir(root, dirname(path))
    await writeFile(path, content)
    await chmod(path, executable ? 0o755 : 0o644)
  }
}

/** Copies the skill directories at their pin, read on the host: no token enters the container. */
export function pluginCopy({ root, filesAt }: PluginCopyOptions): CopyPlugins {
  return async (skills, mounted) => {
    const dir = mounted ?? join(root, `plugins-${randomUUID()}`)
    await makeDir(dir, dir)
    const readers = new Map<string, ReturnType<PluginCopyOptions['filesAt']>>()
    const ready: PluginSkill[] = []
    const leftOut: PluginSkill[] = []
    for (const skill of skills) {
      const { repo, commit } = skill
      const key = `${repo}@${commit}`
      const reader = readers.get(key) ?? filesAt(repo, commit)
      readers.set(key, reader)
      try {
        const read = await reader
        await write(dir, resolve(dir, pluginSkillPath(skill)), await read(skill.dir))
        ready.push(skill)
      } catch {
        leftOut.push(skill)
      }
    }
    return { dir, ready, leftOut }
  }
}
