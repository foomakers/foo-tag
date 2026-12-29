import {
  LinearBacklogApi,
  RestGitHubBacklogApi,
  type BacklogApi,
  type InstallationTokenProvider,
} from '@learnn/connectors'
import type { AppConfig } from '@learnn/shared'
import { readTokenFor, type GitHubSource } from './github-access.js'

/** The read-only backlog connector for `config.tracker` (already resolved against the repo declaration). */
export function selectBacklogApi(
  config: Pick<AppConfig, 'tracker' | 'github' | 'linear'>,
  fetch?: typeof globalThis.fetch,
  tokens?: InstallationTokenProvider,
): BacklogApi {
  if (config.tracker === 'linear')
    return new LinearBacklogApi({
      ...(config.linear?.token && { token: config.linear.token }),
      ...(config.linear?.teamKey && { teamKey: config.linear.teamKey }),
      ...(fetch && { fetch }),
    })
  const token = readTokenFor(config, tokens)
  return new RestGitHubBacklogApi({ ...(token && { token }), ...(fetch && { fetch }) })
}

/**
 * Each bound repository reads through its own binding's tracker (unbound repos use the global one),
 * and GitHub with the credentials in force at each call.
 */
export function routedBacklogApi(
  config: Pick<AppConfig, 'tracker' | 'github' | 'linear' | 'channels'>,
  fetch?: typeof globalThis.fetch,
  source?: GitHubSource,
): BacklogApi {
  const apis = new Map<string | undefined, BacklogApi>()
  const fixed = typeof source === 'function' ? undefined : source
  const apiFor = async ({ owner, name }: { owner: string; name: string }): Promise<BacklogApi> => {
    const tracker =
      config.channels.find(b => b.repo === `${owner}/${name}`)?.tracker ?? config.tracker
    const routed = { ...config, ...(tracker && { tracker }) }
    if (typeof source === 'function' && tracker !== 'linear') {
      const { github, tokens } = await source()
      return selectBacklogApi({ ...routed, github }, fetch, tokens)
    }
    if (!apis.has(tracker)) apis.set(tracker, selectBacklogApi(routed, fetch, fixed))
    return apis.get(tracker)!
  }
  return {
    listIssues: async (repo, f) => (await apiFor(repo)).listIssues(repo, f),
    getIssue: async (repo, n) => (await apiFor(repo)).getIssue(repo, n),
  }
}
