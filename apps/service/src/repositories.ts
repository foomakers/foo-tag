import { channelRepositories, type ChannelRepositories } from '@learnn/collaboration'
import type { BacklogTracker, RepositoryDeps, RefinementRoute } from '@learnn/session'
import type { AppConfig, ConfigStore, TrackerId } from '@learnn/shared'
import type { trackerRouting } from './tracker-route.js'

export type ChannelRepositoriesReader = (channelId: string) => Promise<ChannelRepositories>

/** The list saved in the console, else the binding's own repository; read on every call. */
export const repositoriesReader =
  (
    { channels }: { channels: readonly { channelId: string; repo?: string | undefined }[] },
    store: Pick<ConfigStore, 'getChannelDefaults'>,
  ): ChannelRepositoriesReader =>
  async channelId =>
    channelRepositories(
      channels.find(c => c.channelId === channelId),
      await store.getChannelDefaults(channelId),
    )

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
 * default); any other undetermined repository is asked about, and the read held.
 */
export function backlogTrackers(
  config: AppConfig,
  trackers: ReturnType<typeof trackerRouting>,
  declaration: TrackerDeclaration,
): NonNullable<RepositoryDeps['trackerOf']> {
  return async (thread, resume) => {
    const { repo } = thread
    const { adoption, linearTeam } = await declaration(repo).catch(() => ({
      adoption: '',
      linearTeam: undefined,
    }))
    const teamKey = linearTeam ?? config.linear?.teamKey
    const read = (route: RefinementRoute): BacklogTracker | undefined =>
      route.kind === 'write'
        ? { id: route.tracker, ...(route.tracker === 'linear' && { teamKey }) }
        : undefined
    const route = await trackers.route(thread, adoption, {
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
