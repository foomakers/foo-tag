import { basename } from 'node:path/posix'
import { systemRetryDeps, withRetry, type RetryDeps, type RetryPolicy } from '@learnn/connectors'
import type { Marketplace, MarketplaceSkill, MarketplaceStore } from '@learnn/shared'
import type { SkillFile } from '../repository-workspace/marketplace.js'
import { SkillRefusedError, type SkillsApi } from './sdk.js'

export interface SkillSyncDeps {
  store: Pick<MarketplaceStore, 'getMarketplace' | 'putMarketplace' | 'listPluginEnablements'>
  api: SkillsApi
  /** Reads skill directories of a marketplace at a commit. */
  filesAt: (repo: string, commit: string) => Promise<(dir: string) => Promise<SkillFile[]>>
  retry?: RetryDeps
}

/** One to two minutes in all: a failed message would hold the marketplace's queue for 90. */
const RETRY: RetryPolicy = { baseMs: 2000, factor: 2, maxAttempts: 8, maxDelayMs: 30_000 }

type Registration = Pick<MarketplaceSkill, 'managed' | 'refused'>

/** The skill keeps its id across pins; one deleted at Anthropic is created again. */
async function register(
  api: SkillsApi,
  { dir, managed }: MarketplaceSkill,
  files: readonly SkillFile[],
): Promise<Registration> {
  const name = basename(dir)
  try {
    if (managed) {
      const { skillId } = managed
      const added = await api.addVersion(skillId, name, files).catch((error: unknown) => {
        if (error instanceof SkillRefusedError && error.status === 404) return undefined
        throw error
      })
      if (added) return { managed: { skillId, version: added.version } }
    }
    return { managed: await api.createSkill(name, files) }
  } catch (error) {
    if (!(error instanceof SkillRefusedError)) throw error
    return { ...(managed && { managed }), refused: error.message }
  }
}

function withRegistration(
  marketplace: Marketplace,
  { dir }: MarketplaceSkill,
  registration: Registration,
): Marketplace {
  return {
    ...marketplace,
    revision: marketplace.revision + 1,
    plugins: marketplace.plugins.map(plugin => ({
      ...plugin,
      skills: plugin.skills.map(({ managed, refused, ...skill }) =>
        skill.dir === dir
          ? { ...skill, ...registration }
          : { ...skill, ...(managed && { managed }), ...(refused && { refused }) },
      ),
    })),
  }
}

/**
 * Gives each skill of the plugins that are on a version for the pinned commit (ADR-023). Each one
 * is saved as it lands, so a repeated sync resumes. It ends early when the pin moves: that pin has
 * a sync of its own. Transient errors are tried again here; only an outage that outlasts them, or
 * a refused key, throws.
 */
export async function syncPluginSkills(
  { store, api, filesAt, retry = systemRetryDeps }: SkillSyncDeps,
  repo: string,
): Promise<void> {
  let marketplace = await store.getMarketplace(repo)
  if (!marketplace) return
  const { repo: name, commit, plugins } = marketplace
  const on = (await store.listPluginEnablements())
    .filter(e => e.repo.toLowerCase() === name.toLowerCase() && e.scope !== 'off')
    .map(e => e.plugin)
  const missing = plugins
    .filter(p => on.includes(p.name))
    .flatMap(p => p.skills.filter(s => !s.managed?.version))
  if (!missing.length) return
  const retried = async <T>(work: () => Promise<T>): Promise<T> => {
    const result = await withRetry(work, RETRY, retry)
    if (!result.ok) throw result.error
    return result.value
  }
  const read = await retried(() => filesAt(name, commit))
  for (const skill of missing) {
    const files = await retried(() => read(skill.dir))
    const registration = await retried(() => register(api, skill, files))
    marketplace = withRegistration(marketplace, skill, registration)
    if (!(await store.putMarketplace(marketplace))) return
  }
}
