import { LinearBacklogApi, RestGitHubBacklogApi, type BacklogApi } from '@learnn/connectors'
import type { AppConfig } from '@learnn/shared'

/** The read-only backlog connector for `config.tracker` (already resolved against the repo declaration). */
export function selectBacklogApi(
  config: Pick<AppConfig, 'tracker' | 'github' | 'linear'>,
  fetch?: typeof globalThis.fetch,
): BacklogApi {
  if (config.tracker === 'linear')
    return new LinearBacklogApi({
      ...(config.linear?.token && { token: config.linear.token }),
      ...(config.linear?.teamKey && { teamKey: config.linear.teamKey }),
      ...(fetch && { fetch }),
    })
  return new RestGitHubBacklogApi({
    ...(config.github.token && { token: config.github.token }),
    ...(fetch && { fetch }),
  })
}

/** Each bound repository reads through its own binding's tracker (unbound repos use the global one). */
export function routedBacklogApi(
  config: Pick<AppConfig, 'tracker' | 'github' | 'linear' | 'channels'>,
  fetch?: typeof globalThis.fetch,
): BacklogApi {
  const apis = new Map<string | undefined, BacklogApi>()
  const apiFor = ({ owner, name }: { owner: string; name: string }): BacklogApi => {
    const tracker =
      config.channels.find(b => b.repo === `${owner}/${name}`)?.tracker ?? config.tracker
    if (!apis.has(tracker))
      apis.set(tracker, selectBacklogApi({ ...config, ...(tracker && { tracker }) }, fetch))
    return apis.get(tracker)!
  }
  return {
    listIssues: (repo, f) => apiFor(repo).listIssues(repo, f),
    getIssue: (repo, n) => apiFor(repo).getIssue(repo, n),
  }
}
