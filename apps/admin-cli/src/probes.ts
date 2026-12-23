import type { WriteConnector } from '@learnn/connectors'
import type { ReplicaPort } from '@learnn/integrity'
import type { AppConfig } from '@learnn/shared'
import { fail, pass, type Check } from './check.js'

export type Fetch = (
  url: string,
  init?: { method?: 'POST'; headers?: Record<string, string> },
) => Promise<{
  status: number
  json(): Promise<unknown>
}>

export interface Deps {
  readonly env: NodeJS.ProcessEnv
  readonly fetch: Fetch
  readonly now?: Date
  /** Write connector for an operation type; absent when no external write is configured. */
  readonly connectors?: (operationType: string) => WriteConnector | undefined
  /** Litestream replica; absent when `LITESTREAM_CONFIG` is not set. */
  readonly replica?: ReplicaPort
  /** Monotonic-enough ms clock for timing a restore. */
  readonly clock?: () => number
}

const cause = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function slackAuthTest(token: string, fetch: Fetch) {
  return fetch('https://slack.com/api/auth.test', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })
}

/** Slack bot token accepted by `auth.test` (read-only call). */
export async function slackCheck(config: AppConfig, fetch: Fetch): Promise<Check> {
  if (!config.slack) return pass('slack', 'not configured')
  try {
    const res = await slackAuthTest(config.slack.botToken, fetch)
    const body = (await res.json()) as { ok?: boolean; error?: string }
    return body.ok
      ? pass('slack', 'auth.test ok')
      : fail(
          'slack',
          `auth.test rejected (${body.error ?? `HTTP ${res.status}`}); check SLACK_BOT_TOKEN`,
        )
  } catch (err) {
    return fail('slack', `unreachable: ${cause(err)}`)
  }
}

export function bindingListing(config: AppConfig): Check {
  return pass(
    'binding',
    config.channels.map(b => `${b.channelId} -> ${b.repo ?? '(no repository)'}`).join(', ') ||
      'no channels bound',
  )
}

/** GitHub token can read the bound repository. */
export async function connectorCheck(config: AppConfig, fetch: Fetch): Promise<Check> {
  const repos = config.channels.map(b => b.repo).filter(repo => repo !== undefined)
  if (repos.length === 0) return pass('connectors', 'no repositories bound')
  const token = config.github.token
  if (!token) return fail('connectors', 'GITHUB_TOKEN not set')
  try {
    for (const repo of new Set(repos)) {
      const res = await fetch(`https://api.github.com/repos/${repo}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      })
      if (res.status !== 200)
        return fail(
          'connectors',
          `github HTTP ${res.status} for ${repo}; check GITHUB_TOKEN access`,
        )
    }
    return pass('connectors', `github reads ${repos.join(', ')}`)
  } catch (err) {
    return fail('connectors', `unreachable: ${cause(err)}`)
  }
}

/** S3-compatible storage endpoint answers (any non-5xx response means reachable). */
export async function storageCheck(env: NodeJS.ProcessEnv, fetch: Fetch): Promise<Check> {
  const endpoint = env['STORAGE_ENDPOINT']
  if (!endpoint) return fail('storage', 'STORAGE_ENDPOINT not set')
  try {
    const res = await fetch(`${endpoint.replace(/\/$/, '')}/minio/health/live`)
    return res.status < 500
      ? pass('storage', `${endpoint} reachable`)
      : fail('storage', `${endpoint} answered HTTP ${res.status}`)
  } catch (err) {
    return fail('storage', `${endpoint} unreachable: ${cause(err)}`)
  }
}

/** The three external-reachability probes shared by `init` and `doctor`. */
export const reachability = (config: AppConfig, deps: Deps): Promise<Check[]> =>
  Promise.all([
    slackCheck(config, deps.fetch),
    connectorCheck(config, deps.fetch),
    storageCheck(deps.env, deps.fetch),
  ])
