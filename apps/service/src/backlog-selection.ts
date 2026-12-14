import {
  LinearBacklogApi,
  RestGitHubBacklogApi,
  type BacklogApi,
  type DeclaredTracker,
} from '@learnn/connectors'
import type { AppConfig } from '@learnn/shared'

function resolveTracker(env: AppConfig['tracker'], declared: DeclaredTracker): 'github' | 'linear' {
  const known = declared === 'github' || declared === 'linear' ? declared : undefined
  if (known && env && env !== known)
    throw new Error(
      `LEARNN_TAG_TRACKER=${env} contradicts the repo declaration (${known}); fix one of them`,
    )
  return known ?? env ?? 'github'
}

/**
 * The read-only backlog connector for the repo's tracker: the repo declaration (#43) wins; env
 * `LEARNN_TAG_TRACKER` only fills in when nothing is declared, and a disagreement fails fast.
 */
export function selectBacklogApi(
  config: Pick<AppConfig, 'tracker' | 'github' | 'linear'>,
  declared: DeclaredTracker = 'none',
  fetch?: typeof globalThis.fetch,
): BacklogApi {
  if (resolveTracker(config.tracker, declared) === 'linear')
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
