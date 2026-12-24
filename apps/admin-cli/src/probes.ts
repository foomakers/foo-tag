import { presentGitHubAppMissing } from '@learnn/collaboration'
import { GitHubAppTokenProvider, parseRepoName, type WriteConnector } from '@learnn/connectors'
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
  readonly githubFetch?: typeof globalThis.fetch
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

async function connectorChecks(config: AppConfig, deps: Deps): Promise<Check[]> {
  if (!config.github.app || !config.channels.some(c => c.repo !== undefined)) {
    return [await connectorCheck(config, deps.fetch)]
  }

  const provider = new GitHubAppTokenProvider({
    ...config.github.app,
    fetch: deps.githubFetch ?? globalThis.fetch,
  })
  const repos = new Map<string, string>()
  for (const { repo } of config.channels) {
    if (repo === undefined) continue
    const key = repo.toLowerCase()
    if (!repos.has(key)) repos.set(key, repo)
  }
  return Promise.all([...repos.values()].map(repo => appConnectorCheck(provider, repo)))
}

async function appConnectorCheck(provider: GitHubAppTokenProvider, repo: string): Promise<Check> {
  const name = `connectors ${repo}`
  const ref = parseRepoName(repo)
  const read = await provider.token(ref, 'read')
  const grant = read.ok ? await provider.token(ref, 'issue-write') : read
  if (grant.ok) {
    return pass(name, 'GitHub App access confirmed (Contents read, Issues read/write)')
  }
  if (grant.reason === 'app-missing') {
    const prefix = read.ok ? 'Issues write: ' : ''
    return fail(name, prefix + presentGitHubAppMissing(grant.cause, grant.installUrl))
  }
  const detail =
    grant.detail ?? 'Check GitHub connectivity, GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY'
  return fail(name, `GitHub App access unavailable. ${detail}`)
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

/** External reachability checks shared by `init` and `doctor`. */
export const reachability = (
  config: AppConfig,
  deps: Deps,
): Promise<[slack: Check, connectors: Check[], storage: Check]> =>
  Promise.all([
    slackCheck(config, deps.fetch),
    connectorChecks(config, deps),
    storageCheck(deps.env, deps.fetch),
  ])
