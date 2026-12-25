import { channelRepositories, type ChannelRepositories } from '@learnn/collaboration'
import type { BacklogTracker, RepositoryDeps, RefinementRoute } from '@learnn/session'
import type { AppConfig, ConfigStore, TrackerId } from '@learnn/shared'
import type { trackerRouting } from './tracker-route.js'

export type ChannelRepositoriesReader = (channelId: string) => Promise<ChannelRepositories>

type Declared = { channels: readonly { channelId: string; repo?: string | undefined }[] }

/** The linked channels; only a declared one has a legacy repository. */
export async function linkedChannels(
  { channels }: Declared,
  store: Pick<ConfigStore, 'listBindings'>,
) {
  const linked = await store.listBindings()
  return linked.map(b => ({ ...b, repo: channels.find(c => c.channelId === b.channelId)?.repo }))
}

/**
 * The list saved in the console, for a channel linked there too; else the declared channel's own
 * repository. Read on every call.
 */
export const repositoriesReader =
  (
    { channels }: Declared,
    store: Pick<ConfigStore, 'getBinding' | 'getChannelDefaults'>,
  ): ChannelRepositoriesReader =>
  async channelId => {
    const declared = channels.find(c => c.channelId === channelId)
    const linked = declared ?? ((await store.getBinding(channelId)) && {})
    return channelRepositories(linked, await store.getChannelDefaults(channelId))
  }

/** Whether any channel may use the repository: nothing else is ever mounted. */
export async function isAllowedAnywhere(
  { channels }: Pick<AppConfig, 'channels'>,
  store: Pick<ConfigStore, 'listChannelDefaults'>,
  repo: string,
): Promise<boolean> {
  if (channels.some(c => c.repo === repo)) return true
  return (await store.listChannelDefaults()).some(d => d.repos?.includes(repo))
}

const boundTo = (config: AppConfig, repo: string) => config.channels.find(c => c.repo === repo)

/** The operator's tracker of a repository: only its own binding speaks for it. */
export function configuredTracker(config: AppConfig, repo: string): TrackerId | undefined {
  const binding = boundTo(config, repo)
  return binding && (binding.tracker ?? config.tracker)
}

/** What a repository declares about its tracker, at its current revision. */
export type TrackerDeclaration = (
  repo: string,
) => Promise<{ adoption: string; linearTeam?: string | undefined }>

/**
 * The tracker a backlog read uses. A binding without a tracker means GitHub (its documented
 * default); any other undetermined repository, or an unavailable declaration, is asked about, and
 * the read held.
 */
export function backlogTrackers(
  config: AppConfig,
  trackers: ReturnType<typeof trackerRouting>,
  declaration: TrackerDeclaration,
): NonNullable<RepositoryDeps['trackerOf']> {
  return async (thread, resume) => {
    const { repo } = thread
    const declared = await declaration(repo).catch(() => undefined)
    const teamKey = declared?.linearTeam ?? config.linear?.teamKey
    const read = (route: RefinementRoute): BacklogTracker | undefined =>
      route.kind === 'write'
        ? { id: route.tracker, ...(route.tracker === 'linear' && { teamKey }) }
        : undefined
    const route = await trackers.route(thread, declared?.adoption, {
      configured: configuredTracker(config, repo),
      fallback: boundTo(config, repo) && 'github',
    })
    if (route.kind === 'hold')
      trackers.hold(thread, async answered => {
        const tracker = read(answered)
        if (tracker) await resume(tracker)
      })
    return read(route)
  }
}
