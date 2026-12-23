import {
  LinearBacklogApi,
  RestGitHubBacklogApi,
  type BacklogApi,
  type InstallationTokenProvider,
} from '@learnn/connectors'
import type { AppConfig } from '@learnn/shared'
import { readTokenFor } from './github-access.js'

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

/** Each bound repository reads through its own binding's tracker (unbound repos use the global one). */
export function routedBacklogApi(
  config: Pick<AppConfig, 'tracker' | 'github' | 'linear' | 'channels'>,
  fetch?: typeof globalThis.fetch,
  tokens?: InstallationTokenProvider,
): BacklogApi {
  const apis = new Map<string | undefined, BacklogApi>()
  const apiFor = ({ owner, name }: { owner: string; name: string }): BacklogApi => {
    const tracker =
      config.channels.find(b => b.repo === `${owner}/${name}`)?.tracker ?? config.tracker
    if (!apis.has(tracker))
      apis.set(tracker, selectBacklogApi({ ...config, ...(tracker && { tracker }) }, fetch, tokens))
    return apis.get(tracker)!
  }
  return {
    listIssues: (repo, f) => apiFor(repo).listIssues(repo, f),
    getIssue: (repo, n) => apiFor(repo).getIssue(repo, n),
  }
}
