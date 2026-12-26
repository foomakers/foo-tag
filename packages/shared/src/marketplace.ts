import { z } from 'zod'

/** `owner/name` as GitHub spells it. */
export const repositoryNameSchema = z.string().regex(/^[a-z\d][a-z\d-]*\/[\w.-]+$/i)

export const commitSchema = z.string().regex(/^[0-9a-f]{40}$/)

/** Keep one marketplace within a stored item, and a pin within one atomic write. */
export const MAX_PLUGINS = 90
export const MAX_PLUGIN_SKILLS = 200
export const MAX_SKILL_DESCRIPTION = 500

export const pluginNameSchema = z
  .string()
  .max(100)
  .regex(/^[A-Za-z\d][\w.-]*$/)

/** The Claude Code marketplace manifest, reduced to what a pin needs. */
export const marketplaceManifestSchema = z.object({
  name: z.string(),
  owner: z.object({}),
  metadata: z.object({ pluginRoot: z.string().optional() }).optional(),
  plugins: z
    .array(
      z.object({
        name: pluginNameSchema,
        source: z.unknown(),
        skills: z.union([z.string(), z.array(z.string())]).optional(),
      }),
    )
    .refine(all => new Set(all.map(p => p.name)).size === all.length, 'duplicate plugin'),
})
export type MarketplaceManifest = z.infer<typeof marketplaceManifestSchema>

/** A path inside a repository: relative, normalized. */
const isInside = (path: string) =>
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..')

const pluginSkillSchema = z.strictObject({
  /** The frontmatter name, used to run it. */
  name: z.string().min(1),
  description: z.string().min(1).max(MAX_SKILL_DESCRIPTION),
  /** The skill's directory in the marketplace repository. */
  dir: z.string().refine(isInside, 'must stay inside the repository'),
  /** Git's hash of the directory: it changes with any file in it. */
  tree: commitSchema,
  connectors: z.array(z.string()),
  levels: z.array(z.string()),
  /** The custom skill at Anthropic, kept across pins; `version` is the one of the current pin. */
  managed: z
    .strictObject({ skillId: z.string().min(1), version: z.string().min(1).optional() })
    .optional(),
  /** Why the Skills API refused it at the current pin. */
  refused: z.string().min(1).optional(),
})
export type MarketplaceSkill = z.infer<typeof pluginSkillSchema>

const pluginSchema = z.strictObject({
  name: pluginNameSchema,
  skills: z.array(pluginSkillSchema),
  /** Skills that failed validation. */
  errors: z.array(z.strictObject({ skill: z.string(), reason: z.string() })),
  /** Why it cannot be enabled: the pin does not cover its source, or it has no `skills/`. */
  unsupported: z.enum(['external-source', 'no-skills']).optional(),
})
export type MarketplacePlugin = z.infer<typeof pluginSchema>

/** A marketplace at its pinned commit (ADR-023). */
export const marketplaceSchema = z.strictObject({
  repo: repositoryNameSchema,
  commit: commitSchema,
  /** Grows by one at each write: a write over an older read is refused. */
  revision: z.number().int().positive(),
  plugins: z
    .array(pluginSchema)
    .max(MAX_PLUGINS)
    .refine(all => new Set(all.map(p => p.name)).size === all.length, 'duplicate plugin')
    .refine(all => all.flatMap(p => p.skills).length <= MAX_PLUGIN_SKILLS, 'too many skills'),
})
export type Marketplace = z.infer<typeof marketplaceSchema>

export const pluginScopeSchema = z.union([
  z.enum(['off', 'all']),
  /** Channel ids. */
  z.array(z.string().min(1)).min(1),
])
export type PluginScope = z.infer<typeof pluginScopeSchema>

/** Where a plugin is on. A plugin without one is off. */
export const pluginEnablementSchema = z.strictObject({
  repo: repositoryNameSchema,
  plugin: pluginNameSchema,
  scope: pluginScopeSchema,
})
export type PluginEnablement = z.infer<typeof pluginEnablementSchema>

/** GitHub ignores the case of a repository name. */
export const marketplaceKey = (repo: string): string => repo.toLowerCase()

export const pluginKey = ({ repo, plugin }: Pick<PluginEnablement, 'repo' | 'plugin'>): string =>
  `${marketplaceKey(repo)}#${plugin}`

/** Marketplaces and where their plugins are on. There is no delete. */
export interface MarketplaceStore {
  /**
   * All-or-nothing conditional write (1 item + one per plugin in `off`): revision 1 adds, revision
   * n replaces n - 1, anything else is false with nothing written. Rejects an item that fails the
   * schema.
   */
  putMarketplace(marketplace: Marketplace, off?: readonly string[]): Promise<boolean>
  getMarketplace(repo: string): Promise<Marketplace | undefined>
  /** Ordered by repository, ignoring case. */
  listMarketplaces(): Promise<Marketplace[]>
  /** Single-row upsert; rejects (nothing written) an item that fails the schema. */
  putPluginEnablement(enablement: PluginEnablement): Promise<void>
  /** Ordered by repository and plugin. */
  listPluginEnablements(): Promise<PluginEnablement[]>
}
