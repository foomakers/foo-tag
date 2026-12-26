import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'
import { pluginCopy } from './plugin-copy.js'

const [A, B] = ['a'.repeat(40), 'b'.repeat(40)] as [string, string]
const skill = (name: string, repo = 'acme/skills', commit = A): PluginSkill => ({
  ...{ repo, commit, plugin: 'flow', name, dir: `p/skills/${name}` },
})
const text = (content: string) => Buffer.from(content)

async function setup(
  files: Record<string, { path: string; content: Uint8Array; executable?: boolean }[]>,
) {
  const root = await mkdtemp(join(tmpdir(), 'plugins-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const reads: string[] = []
  const copy = pluginCopy({
    root,
    filesAt: async (repo, commit) => {
      reads.push(`${repo}@${commit}`)
      if (commit === B) throw new Error('gone')
      return async dir => files[dir] ?? Promise.reject(new Error('missing'))
    },
  })
  return { root, copy, reads }
}

it('writes the enabled skills alone, readable by the container user', async () => {
  const { root, copy, reads } = await setup({
    'p/skills/notes': [
      { path: 'SKILL.md', content: text('notes') },
      { path: 'bin/run.sh', content: text('run'), executable: true },
    ],
    'p/skills/plan': [{ path: 'SKILL.md', content: text('plan') }],
  })
  const plugins = [skill('notes'), skill('plan')]
  const { dir, ready, leftOut } = await copy(plugins)
  expect([ready, leftOut]).toEqual([plugins, []])
  expect(reads).toEqual([`acme/skills@${A}`])
  const skills = join(dir, 'acme/skills/p/skills')
  expect((await readdir(skills)).sort()).toEqual(['notes', 'plan'])
  expect(await readFile(join(skills, 'notes/SKILL.md'), 'utf8')).toBe('notes')
  const mode = async (path: string) => (await stat(path)).mode & 0o777
  expect(await mode(dir)).toBe(0o755)
  expect(await mode(join(skills, 'notes/bin'))).toBe(0o755)
  expect(await mode(join(skills, 'notes/SKILL.md'))).toBe(0o644)
  expect(await mode(join(skills, 'notes/bin/run.sh'))).toBe(0o755)
  expect(await readdir(root)).toHaveLength(1)
})

it('leaves out what it cannot read at the pin, and keeps the rest', async () => {
  const { copy } = await setup({ 'p/skills/notes': [{ path: 'SKILL.md', content: text('x') }] })
  const gone = skill('old', 'beta/tools', B)
  const { ready, leftOut } = await copy([skill('notes'), skill('missing'), gone])
  expect(ready).toEqual([skill('notes')])
  expect(leftOut).toEqual([skill('missing'), gone])
})

it('writes nothing outside its directory', async () => {
  const { root, copy } = await setup({
    'p/skills/evil': [{ path: '../../../../../../escaped', content: text('x') }],
  })
  const { leftOut } = await copy([skill('evil')])
  expect(leftOut).toEqual([skill('evil')])
  expect((await readdir(root, { recursive: true })).join()).not.toContain('escaped')
})
