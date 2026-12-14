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
