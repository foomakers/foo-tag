import { marketplaceKey, type Marketplace, type PluginEnablement } from '@learnn/shared'
import { SKILL_MANIFEST } from './skill-loader.js'
import type { ExcludedSkill, PluginSkill, Skill, SkillSet } from './skill-validator.js'

const isOn = ({ scope }: PluginEnablement, channelId: string) =>
  scope === 'all' || (scope !== 'off' && scope.includes(channelId))

/** The skills of the plugins on in the channel, in marketplace then manifest order. */
function pluginSkills(
  marketplaces: readonly Marketplace[],
  enablements: readonly PluginEnablement[],
  channelId: string,
): Skill[] {
  const isEnabled = (repo: string, plugin: string) =>
    enablements.some(
      e =>
        marketplaceKey(e.repo) === marketplaceKey(repo) &&
        e.plugin === plugin &&
        isOn(e, channelId),
    )
  return [...marketplaces]
    .sort((a, b) => (marketplaceKey(a.repo) < marketplaceKey(b.repo) ? -1 : 1))
    .flatMap(({ repo, commit, plugins }) =>
      plugins
        .filter(p => isEnabled(repo, p.name))
        .flatMap(({ name: plugin, skills }) =>
          skills.map(({ name, description, dir, connectors, levels, managed }): Skill => {
            const { skillId, version } = managed ?? {}
            const origin: PluginSkill = {
              ...{ repo, commit, plugin, name, dir },
              ...(skillId && version && { managed: { skillId, version } }),
            }
            const frontmatter = { name, description, connectors, levels }
            return { name, path: `${dir}/${SKILL_MANIFEST}`, frontmatter, plugin: origin }
          }),
        ),
    )
}

/**
 * The skills of a channel on a repository: the repository's own, then those of the plugins on
 * there. The repository wins a name, also with a skill it had to exclude; a name two plugins share
 * belongs to neither.
 */
export function resolveChannelSkills({
  repository,
  marketplaces,
  enablements,
  channelId,
}: {
  repository: SkillSet
  marketplaces: readonly Marketplace[]
  enablements: readonly PluginEnablement[]
  channelId: string
}): SkillSet {
  // Its names are unknown, so a collision would go unseen.
  if (repository.unavailable) return repository
  const taken = new Set([
    ...repository.runnable.map(s => s.name),
    ...repository.errors.map(e => e.skill),
  ])
  const candidates = pluginSkills(marketplaces, enablements, channelId)
  const runnable = [...repository.runnable]
  const excluded: ExcludedSkill[] = []
  for (const skill of new Set(candidates.map(s => s.name))) {
    const group = candidates.filter(s => s.name === skill)
    const [only, another] = group
    if (only && !another && !taken.has(skill)) runnable.push(only)
    else
      excluded.push({
        skill,
        reason: taken.has(skill) ? 'repository' : 'plugins',
        from: group.flatMap(({ plugin }) =>
          plugin ? [{ repo: plugin.repo, plugin: plugin.plugin }] : [],
        ),
      })
  }
  return { ...repository, runnable, excluded }
}
