import { can } from '@learnn/collaboration'
import {
  GitHubAppRepositoryAccess,
  parseRepoName,
  type GitHubAppMissingCause,
} from '@learnn/connectors'
import {
  diffMarketplace,
  loadMarketplace,
  type GitHubFetch,
  type LoadedMarketplace,
  type MarketplaceDiff,
  type MarketplaceFailure,
} from '@learnn/execution'
import {
  commitSchema,
  marketplaceKey,
  pluginScopeSchema,
  repositoryNameSchema,
  type AppConfig,
  type Marketplace,
  type MarketplacePlugin,
  type MarketplaceStore,
  type PluginEnablement,
  type PluginScope,
} from '@learnn/shared'
import { appTokensFor, type GitHubSource } from './github-access.js'

type Unreachable =
  | { ok: false; reason: 'no-app' | 'unavailable' }
  | { ok: false; reason: 'app-missing'; cause: GitHubAppMissingCause; installUrl: string }

export type ReadMarketplace = (
  repo: string,
  commit?: string,
) => Promise<LoadedMarketplace | Unreachable>

/** Reads with the GitHub App in force, asked again at each read. Without one nothing is readable. */
export const marketplaceReader =
  (config: Pick<AppConfig, 'github'>, source: GitHubSource, fetch?: GitHubFetch): ReadMarketplace =>
  async (repo, commit) => {
    const tokens = await appTokensFor(config, source)
    if (!tokens) return { ok: false, reason: 'no-app' }
    // `mount` is the narrowest grant: the contents of one repository.
    const access = await new GitHubAppRepositoryAccess(tokens).check(parseRepoName(repo), 'mount')
    if (access.status === 'unavailable') return { ok: false, reason: 'unavailable' }
    if (access.status === 'app-missing') {
      const { cause, installUrl } = access
      return { ok: false, reason: 'app-missing', cause, installUrl }
    }
    const token = (ref: Parameters<typeof tokens.token>[0]) => tokens.token(ref, 'mount')
    return loadMarketplace({ repo, token, ...(fetch && { fetch }) }, commit)
  }

interface LinkedChannel {
  id: string
  name?: string | undefined
  platform: string
}

export interface MarketplacesDeps {
  roles: Parameters<typeof can>[0]
  store: MarketplaceStore
  read: ReadMarketplace
  /** The linked channels. */
  channels: () => Promise<LinkedChannel[]>
  /** Called after a pin or an enablement: Managed Agents needs the skills registered. */
  changed: (marketplace: Marketplace) => Promise<void>
  logger: {
    info(entry: object, message: string): void
    error(entry: object, message: string): void
  }
}

export type MarketplaceRefusal =
  | {
      status:
        | 'org-admin-required'
        | 'invalid'
        | 'unknown'
        | 'already-added'
        | 'changed-meanwhile'
        | 'unsupported'
        | 'unknown-channel'
    }
  | { status: 'unreadable'; why: { reason: MarketplaceFailure } | Unreachable }

type Saved = { status: 'saved'; repo: string; commit: string }

interface PluginView extends Pick<MarketplacePlugin, 'name' | 'errors' | 'unsupported'> {
  scope: PluginScope
  skills: { name: string; refused?: string | undefined }[]
}

export interface MarketplaceList {
  marketplaces: { repo: string; commit: string; plugins: PluginView[] }[]
  channels: LinkedChannel[]
}

/** What a pin would change; plugins it switches off come first. */
export interface MarketplacePreview extends Omit<MarketplaceDiff, 'dropped'> {
  from: string
  commit: string
  dropped: { plugin: string; on: boolean }[]
}

const isAdmin = ({ roles }: MarketplacesDeps, actorId: string) =>
  can(roles, actorId, { action: 'org-defaults' })

const fieldsOf = (input: unknown) => (input ?? {}) as Record<string, unknown>

/** `owner/name`, also from its GitHub address. */
function repositoryOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value
    .trim()
    .replace(/^(https:\/\/)?github\.com\//i, '')
    .replace(/\/$|\.git$/g, '')
  return repositoryNameSchema.safeParse(name).success && !/\/\.\.?$/.test(name) ? name : undefined
}

const scopeOf = (enablements: readonly PluginEnablement[], repo: string, plugin: string) =>
  enablements.find(e => marketplaceKey(e.repo) === marketplaceKey(repo) && e.plugin === plugin)
    ?.scope ?? 'off'

/** A hook that fails leaves the change saved: a session names the skills it misses. */
async function announce({ changed, logger }: MarketplacesDeps, marketplace: Marketplace) {
  await changed(marketplace).catch(() =>
    logger.error({ marketplace: marketplace.repo }, 'plugin skills sync not requested'),
  )
}

export async function listMarketplaces(
  deps: MarketplacesDeps,
  actorId: string,
): Promise<({ status: 'listed' } & MarketplaceList) | MarketplaceRefusal> {
  if (!(await isAdmin(deps, actorId))) return { status: 'org-admin-required' }
  const [marketplaces, enablements, channels] = await Promise.all([
    deps.store.listMarketplaces(),
    deps.store.listPluginEnablements(),
    deps.channels(),
  ])
  return {
    status: 'listed',
    marketplaces: marketplaces.map(({ repo, commit, plugins }) => ({
      ...{ repo, commit },
      plugins: plugins.map(({ name, skills, errors, unsupported }) => ({
        ...{ name, errors, unsupported },
        scope: scopeOf(enablements, repo, name),
        skills: skills.map(({ name, refused }) => ({ name, refused })),
      })),
    })),
    channels,
  }
}

export async function addMarketplace(
  deps: MarketplacesDeps,
  actorId: string,
  input: unknown,
): Promise<Saved | MarketplaceRefusal> {
  const { store, read, logger } = deps
  if (!(await isAdmin(deps, actorId))) return { status: 'org-admin-required' }
  const repo = repositoryOf(fieldsOf(input)['repo'])
  if (!repo) return { status: 'invalid' }
  if (await store.getMarketplace(repo)) return { status: 'already-added' }
  const found = await read(repo)
  if (!found.ok) return { status: 'unreadable', why: found }
  const { commit, plugins } = found
  if (!(await store.putMarketplace({ repo, commit, revision: 1, plugins })))
    return { status: 'already-added' }
  logger.info({ actor: actorId, marketplace: repo, commit }, 'marketplace added')
  return { status: 'saved', repo, commit }
}

export async function setPluginScope(
  deps: MarketplacesDeps,
  actorId: string,
  input: unknown,
): Promise<{ status: 'saved' } | MarketplaceRefusal> {
  const { store, logger } = deps
  if (!(await isAdmin(deps, actorId))) return { status: 'org-admin-required' }
  const { repo: name, plugin, scope: wanted } = fieldsOf(input)
  const scope = pluginScopeSchema.safeParse(wanted).data
  if (!scope) return { status: 'invalid' }
  const marketplace = await marketplaceNamed(store, name)
  const found = marketplace?.plugins.find(p => p.name === plugin)
  if (!marketplace || !found) return { status: 'unknown' }
  if (found.unsupported) return { status: 'unsupported' }
  if (Array.isArray(scope)) {
    const linked = (await deps.channels()).map(c => c.id)
    if (!scope.every(id => linked.includes(id))) return { status: 'unknown-channel' }
  }
  const { repo } = marketplace
  await store.putPluginEnablement({ repo, plugin: found.name, scope })
  logger.info(
    { actor: actorId, marketplace: repo, plugin: found.name, scope },
    'plugin scope saved',
  )
  if (scope !== 'off') await announce(deps, marketplace)
  return { status: 'saved' }
}

async function marketplaceNamed(store: MarketplaceStore, name: unknown) {
  const repo = repositoryOf(name)
  return repo ? store.getMarketplace(repo) : undefined
}

/** The marketplace now and at the asked commit, by default its head. */
export async function previewUpdate(
  deps: MarketplacesDeps,
  actorId: string,
  input: unknown,
): Promise<({ status: 'previewed' } & MarketplacePreview) | MarketplaceRefusal> {
  if (!(await isAdmin(deps, actorId))) return { status: 'org-admin-required' }
  const { repo, commit: typed } = fieldsOf(input)
  const wanted = commitSchema.optional().safeParse(typed)
  if (!wanted.success) return { status: 'invalid' }
  const current = await marketplaceNamed(deps.store, repo)
  if (!current) return { status: 'unknown' }
  const next = await deps.read(current.repo, wanted.data)
  if (!next.ok) return { status: 'unreadable', why: next }
  const enablements = await deps.store.listPluginEnablements()
  const { added, changed, dropped } = diffMarketplace(current.plugins, next.plugins)
  return {
    status: 'previewed',
    from: current.commit,
    commit: next.commit,
    added,
    dropped: dropped
      .map(plugin => ({ plugin, on: scopeOf(enablements, current.repo, plugin) !== 'off' }))
      .sort((a, b) => Number(b.on) - Number(a.on)),
    changed,
  }
}

/** The custom skill of a name lives on; its version belongs to the commit it was made from. */
function keepManaged(before: readonly MarketplacePlugin[], after: readonly MarketplacePlugin[]) {
  return after.map(plugin => {
    const known = before.find(p => p.name === plugin.name)?.skills
    return {
      ...plugin,
      skills: plugin.skills.map(skill => {
        const skillId = known?.find(s => s.name === skill.name)?.managed?.skillId
        return skillId ? { ...skill, managed: { skillId } } : skill
      }),
    }
  })
}

/** Moves the pin to the previewed commit, unless it moved since. */
export async function pinMarketplace(
  deps: MarketplacesDeps,
  actorId: string,
  input: unknown,
): Promise<Saved | MarketplaceRefusal> {
  const { store, read, logger } = deps
  if (!(await isAdmin(deps, actorId))) return { status: 'org-admin-required' }
  const { repo: name, from, commit: wanted } = fieldsOf(input)
  const pin = commitSchema.safeParse(wanted)
  if (!pin.success) return { status: 'invalid' }
  const current = await marketplaceNamed(store, name)
  if (!current) return { status: 'unknown' }
  if (current.commit !== from) return { status: 'changed-meanwhile' }
  const { repo } = current
  const next = await read(repo, pin.data)
  if (!next.ok) return { status: 'unreadable', why: next }
  const { commit } = next
  const plugins = keepManaged(current.plugins, next.plugins)
  const enablements = await store.listPluginEnablements()
  // Only a plugin on both sides keeps its scope: one that comes back starts off.
  const { added, dropped } = diffMarketplace(current.plugins, plugins)
  const off = [...added, ...dropped].filter(p => scopeOf(enablements, repo, p) !== 'off')
  const pinned = { repo, commit, revision: current.revision + 1, plugins }
  if (!(await store.putMarketplace(pinned, off))) return { status: 'changed-meanwhile' }
  logger.info({ actor: actorId, marketplace: repo, from, commit, off }, 'marketplace pinned')
  await announce(deps, pinned)
  return { status: 'saved', repo, commit }
}
