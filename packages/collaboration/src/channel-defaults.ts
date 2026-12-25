import {
  channelDefaultsSchema,
  efforts,
  repositoryNameSchema,
  type ChannelDefaults,
  type ConfigStore,
} from '@learnn/shared'
import {
  readEnvironments,
  type EnvironmentAccess,
  type EnvironmentOption,
  type EnvironmentView,
} from './effective-environment.js'
import { channelRepositories, type RepositoryCheck, type RepositoryProblem } from './repository.js'
import { can } from './roles.js'

type RoleStores = Parameters<typeof can>[0]

interface LinkedChannel {
  channelId: string
  connectors?: string[] | undefined
  repo?: string | undefined
}

export interface ChannelDefaultsDeps {
  roles: RoleStores
  defaults: Pick<ConfigStore, 'getChannelDefaults' | 'putChannelDefaults' | 'listChannelDefaults'>
  /** The linked channels, with the Connectors enabled for each and the legacy repository. */
  channels: LinkedChannel[]
  /** Checks a repository added to a list; absent ⇒ GitHub answers at use. */
  access?: RepositoryCheck | undefined
  /** The models the org allows. */
  models: string[]
  environments: EnvironmentAccess
  logger: { info(entry: object, message: string): void }
}

export interface AllowedValues {
  models: string[]
  efforts: string[]
  connectors: string[]
  environments: EnvironmentOption[]
}

export interface ChannelDefaultsRow {
  channelId: string
  defaults: Omit<ChannelDefaults, 'channelId'>
  allowed: AllowedValues
  editable: boolean
  staleModel: boolean
  /** The effective one, the org's when the channel has none. */
  environment?: EnvironmentView | undefined
}

export type SaveChannelDefaultsOutcome =
  | { status: 'saved' | 'admin-required' | 'unknown' }
  | { status: 'not-allowed'; allowed: AllowedValues }
  /** Not `owner/name`, or a default outside the list. */
  | { status: 'invalid-repository'; repo: string }
  | ({ status: 'repository-refused'; repo: string } & RepositoryProblem)

const fields = ['model', 'effort', 'connectors', 'repos', 'defaultRepo', 'environmentId'] as const

function allowedFor(
  deps: ChannelDefaultsDeps,
  environments: EnvironmentOption[],
  connectors: string[] = [],
): AllowedValues {
  return { models: deps.models, efforts: [...efforts], connectors, environments }
}

const allows = (allowed: AllowedValues, item: ChannelDefaults) =>
  (item.model === undefined || allowed.models.includes(item.model)) &&
  (item.environmentId === undefined ||
    allowed.environments.some(e => e.id === item.environmentId)) &&
  (item.connectors ?? []).every(c => allowed.connectors.includes(c))

type Change = Record<string, unknown>

/** The list to save, without repeated names; a change that does not name one keeps the saved. */
function withRepositories(change: Change, previous: ChannelDefaults | undefined): Change {
  if (change['repos'] === undefined) {
    const { repos, defaultRepo } = previous ?? {}
    return { ...change, ...(repos && { repos }), ...(defaultRepo && { defaultRepo }) }
  }
  const repos = change['repos']
  if (!Array.isArray(repos)) return change
  const spelled = new Map<string, unknown>()
  for (const repo of repos) {
    const key = String(repo).toLowerCase()
    if (!spelled.has(key)) spelled.set(key, repo)
  }
  return { ...change, repos: [...spelled.values()] }
}

/** The first repository that cannot be saved, and why. Only added ones are checked for access. */
async function refusedRepository(
  { access }: ChannelDefaultsDeps,
  { repos, defaultRepo }: Change,
  current: readonly string[],
): Promise<SaveChannelDefaultsOutcome | undefined> {
  if (!Array.isArray(repos)) return undefined
  const names = repos.map(String)
  const invalid = names.find(repo => !repositoryNameSchema.safeParse(repo).success)
  if (invalid !== undefined) return { status: 'invalid-repository', repo: invalid }
  if (defaultRepo !== undefined && !names.includes(String(defaultRepo)))
    return { status: 'invalid-repository', repo: String(defaultRepo) }
  const added = names.filter(repo => !current.includes(repo))
  const problems = await Promise.all(
    added.map(async repo => ({ repo, found: await access?.(repo) })),
  )
  for (const { repo, found } of problems)
    if (found) return { status: 'repository-refused', repo, ...found }
  return undefined
}

/** The role is read after the channel is known and before the write, on every save. */
export async function saveChannelDefaults(
  deps: ChannelDefaultsDeps,
  actorId: string,
  change: unknown,
): Promise<SaveChannelDefaultsOutcome> {
  const input = change && typeof change === 'object' ? (change as Change) : {}
  const channel = deps.channels.find(c => c.channelId === input['channelId'])
  if (!channel) return { status: 'unknown' }
  const previous = await deps.defaults.getChannelDefaults(channel.channelId)
  if (
    !(await can(deps.roles, actorId, { action: 'channel-defaults', channelId: channel.channelId }))
  )
    return { status: 'admin-required' }
  const { options } = await readEnvironments(deps.environments)
  const allowed = allowedFor(deps, options, channel.connectors)
  const wanted = withRepositories(input, previous)
  const current = channelRepositories(channel, previous).allowed
  const refused = await refusedRepository(deps, wanted, current)
  if (refused) return refused
  const parsed = channelDefaultsSchema.safeParse(wanted)
  const item = parsed.success ? parsed.data : undefined
  if (!item || !allows(allowed, item)) return { status: 'not-allowed', allowed }
  const changed = fields.filter(f => JSON.stringify(item[f]) !== JSON.stringify(previous?.[f]))
  if (changed.length === 0) return { status: 'saved' }
  await deps.defaults.putChannelDefaults(item)
  deps.logger.info(
    { actor: actorId, channel: item.channelId, fields: changed },
    'channel defaults saved',
  )
  return { status: 'saved' }
}

function answersOf(saved: ChannelDefaults | undefined, enabled: readonly string[]) {
  const { model, effort, connectors, environmentId } = saved ?? {}
  return {
    ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }),
    ...(connectors && { connectors: connectors.filter(c => enabled.includes(c)) }),
    ...(environmentId !== undefined && { environmentId }),
  }
}

function repositoriesOf(
  channel: { repo?: string | undefined },
  saved: ChannelDefaults | undefined,
) {
  const { allowed, defaultRepo } = channelRepositories(channel, saved)
  return {
    ...((saved?.repos || allowed.length > 0) && { repos: [...allowed] }),
    ...(defaultRepo && { defaultRepo }),
  }
}

/** Every linked channel with its stored defaults, what the actor may set, and whether they may edit. */
export async function listChannelDefaults(
  deps: ChannelDefaultsDeps,
  actorId: string,
): Promise<ChannelDefaultsRow[]> {
  const [stored, environments] = await Promise.all([
    deps.defaults.listChannelDefaults(),
    readEnvironments(deps.environments),
  ])
  return Promise.all(
    deps.channels.map(async ({ channelId, connectors = [], repo }) => {
      const saved = stored.find(d => d.channelId === channelId)
      return {
        channelId,
        defaults: { ...answersOf(saved, connectors), ...repositoriesOf({ repo }, saved) },
        allowed: allowedFor(deps, environments.options, connectors),
        editable: await can(deps.roles, actorId, { action: 'channel-defaults', channelId }),
        /** The stored model is no longer one the org allows. */
        staleModel: saved?.model !== undefined && !deps.models.includes(saved.model),
        environment: environments.effective({}, { environmentId: saved?.environmentId }),
      }
    }),
  )
}
