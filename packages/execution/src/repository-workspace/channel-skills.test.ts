import { expect, it } from 'vitest'
import type { Marketplace, MarketplaceSkill, PluginScope } from '@learnn/shared'
import { resolveChannelSkills } from './channel-skills.js'
import type { SkillSet } from './skill-validator.js'

const commit = 'a'.repeat(40)
const own = (name: string) => ({
  name,
  path: `.claude/skills/${name}/SKILL.md`,
  frontmatter: { name, description: name, connectors: [], levels: [] },
})
const repository: SkillSet = { runnable: [own('refine')], errors: [] }
const skill = (name: string, more: Partial<MarketplaceSkill> = {}): MarketplaceSkill => ({
  ...{ name, description: `${name} skill`, dir: `p/skills/${name}`, tree: commit },
  ...{ connectors: ['github'], levels: ['read'] },
  ...more,
})
const market = (repo: string, plugins: Record<string, MarketplaceSkill[]>): Marketplace => ({
  ...{ repo, commit, revision: 1 },
  plugins: Object.entries(plugins).map(([name, skills]) => ({ name, skills, errors: [] })),
})
const on = (plugin: string, scope: PluginScope, repo = 'acme/skills') => ({ repo, plugin, scope })

const resolve = (
  marketplaces: Marketplace[],
  enablements: ReturnType<typeof on>[],
  set: SkillSet = repository,
) => resolveChannelSkills({ repository: set, marketplaces, enablements, channelId: 'C1' })
const names = (set: SkillSet) => set.runnable.map(s => s.name)

const one = market('acme/skills', { notes: [skill('notes')] })

it.each([
  ['all channels', 'all', ['refine', 'notes']],
  ['this channel', ['C2', 'C1'], ['refine', 'notes']],
  ['another channel', ['C2'], ['refine']],
  ['off', 'off', ['refine']],
] as [string, PluginScope, string[]][])('a plugin on for %s', (_, scope, expected) => {
  expect(names(resolve([one], [on('notes', scope)]))).toEqual(expected)
})

it('leaves the repository set as it is without an enablement', () => {
  expect(resolve([one], [])).toEqual({ ...repository, excluded: [] })
})

it('carries where each plugin skill comes from, its grants and its pinned version', () => {
  const managed = { skillId: 'skill_1', version: 'skver_1' }
  const pinned = market('Acme/skills', { notes: [skill('notes', { managed })] })
  const [, found] = resolve([pinned], [on('notes', 'all')]).runnable
  expect(found).toEqual({
    name: 'notes',
    path: 'p/skills/notes/SKILL.md',
    frontmatter: {
      ...{ name: 'notes', description: 'notes skill' },
      ...{ connectors: ['github'], levels: ['read'] },
    },
    plugin: {
      ...{ repo: 'Acme/skills', commit, plugin: 'notes', name: 'notes', dir: 'p/skills/notes' },
      managed,
    },
  })
})

it('has no managed version until the current pin is synced', () => {
  const synced = market('acme/skills', { notes: [skill('notes', { managed: { skillId: 's' } })] })
  const [, found] = resolve([synced], [on('notes', 'all')]).runnable
  expect(found?.plugin).not.toHaveProperty('managed')
})

it.each([
  ['runnable', repository],
  ['invalid', { runnable: [], errors: [{ skill: 'refine', reason: 'ambiguous' }] }],
] as [string, SkillSet][])('a %s repository skill wins over a plugin, named', (_, set) => {
  const clash = market('acme/skills', { flow: [skill('refine'), skill('plan')] })
  const merged = resolve([clash], [on('flow', 'all')], set)
  expect(merged.runnable.filter(s => s.name === 'refine')).toEqual(set.runnable)
  expect(names(merged)).toContain('plan')
  expect(merged.excluded).toEqual([
    { skill: 'refine', reason: 'repository', from: [{ repo: 'acme/skills', plugin: 'flow' }] },
  ])
})

it('two plugins with the same skill name are both excluded for it, whatever the order', () => {
  const a = market('acme/skills', { x: [skill('dup'), skill('only-x')], y: [skill('dup')] })
  const b = market('beta/tools', { x: [skill('dup')] })
  const enabled = [on('x', 'all'), on('y', 'all'), on('x', 'all', 'beta/tools')]
  const merged = resolve([a, b], enabled)
  expect(names(merged)).toEqual(['refine', 'only-x'])
  expect(merged.excluded).toEqual([
    {
      skill: 'dup',
      reason: 'plugins',
      from: [
        { repo: 'acme/skills', plugin: 'x' },
        { repo: 'acme/skills', plugin: 'y' },
        { repo: 'beta/tools', plugin: 'x' },
      ],
    },
  ])
  expect(resolve([b, a], enabled.toReversed())).toEqual(merged)
})

it('ignores a plugin that is no longer usable', () => {
  const dropped = { ...one, plugins: [] }
  expect(names(resolve([dropped], [on('notes', 'all')]))).toEqual(['refine'])
})

it('adds nothing to a repository it could not read: a collision would go unseen', () => {
  const unread: SkillSet = { runnable: [], errors: [], unavailable: true }
  expect(resolve([one], [on('notes', 'all')], unread)).toEqual(unread)
})
