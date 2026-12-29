import { GitHubWriteConnector, type GitHubWriteApi } from './github-write.js'
import { parseRepoName } from './github.js'
import { GitHubAppTokenProvider } from './github/app-token-provider.js'
import {
  resolveGitHubToken,
  type GitHubTokenSource,
  type InstallationTokenProvider,
} from './github/clone-source.js'
import { SlackPostConnector, type SlackPostApi } from './slack-post.js'
import type { WriteConnector } from './write.js'

type Fetch = typeof globalThis.fetch

/** An error carrying the HTTP status, read by `classifyWriteError` (4xx except 408/429 → failed). */
const httpError = (status: number | undefined, detail: string): Error =>
  Object.assign(new Error(detail), status === undefined ? {} : { status })

const MAX_PAGES = 20
class MarkerScanTruncated extends Error {}

/** GitHub REST adapter of the write port. Lookups list recent items (no search-index lag). */
export class RestGitHubWriteApi implements GitHubWriteApi {
  private readonly base: string
  constructor(
    private readonly opts: {
      token: GitHubTokenSource
      fetch: Fetch
      baseUrl?: string
      creator?: string
    },
  ) {
    this.base = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  }

  private async call<T>(repo: string, method: string, path: string, body?: unknown): Promise<T> {
    const ref = parseRepoName(repo)
    const scoped = typeof this.opts.token === 'function'
    const grant = await resolveGitHubToken(this.opts.token, ref).catch(() => undefined)
    if (!grant?.ok || !grant.value) throw httpError(401, 'GitHub token unavailable')
    const endpoint = `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}${path}`
    const res = await this.opts
      .fetch(`${this.base}${endpoint}`, {
        method,
        ...(scoped && { redirect: 'error' }),
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          Authorization: `Bearer ${grant.value}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      .catch((error: unknown) => {
        throw scoped ? new Error('GitHub request failed') : error
      })
    if (!res.ok) throw httpError(res.status, `github ${method} ${endpoint}: HTTP ${res.status}`)
    return (await res.json().catch((error: unknown) => {
      throw scoped ? new Error('Invalid GitHub response') : error
    })) as T
  }

  async createIssue(repo: string, title: string, body: string): Promise<string> {
    return (await this.call<{ html_url: string }>(repo, 'POST', '/issues', { title, body }))
      .html_url
  }

  async commentIssue(repo: string, number: number, body: string): Promise<string> {
    return (
      await this.call<{ html_url: string }>(repo, 'POST', `/issues/${number}/comments`, { body })
    ).html_url
  }

  async findByMarker(
    repo: string,
    marker: string,
    scope: { issueNumber?: number | undefined; since?: string | undefined },
  ): Promise<string | undefined> {
    if (scope.issueNumber !== undefined)
      return this.findMarkerIn(repo, marker, `/issues/${scope.issueNumber}/comments`)

    const since = scope.since ? `&since=${encodeURIComponent(scope.since)}` : ''
    const base = `/issues?state=all&sort=created&direction=desc${since}`
    // The creator is a hint: the App and the legacy token may use different actors.
    const creator = this.opts.creator
    if (creator) {
      const match = await this.findMarkerIn(
        repo,
        marker,
        `${base}&creator=${encodeURIComponent(creator)}`,
      ).catch((error: unknown) => {
        if (!(error instanceof MarkerScanTruncated)) throw error
        // A capped author scan is only a hint. The general scan can still find the marker.
        return undefined
      })
      if (match) return match
    }
    return this.findMarkerIn(repo, marker, base)
  }

  private async findMarkerIn(repo: string, marker: string, base: string) {
    type Item = { body?: string | null; html_url: string; pull_request?: unknown }
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = await this.call<Item[]>(
        repo,
        'GET',
        `${base}${base.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
      )
      const hit = items.find(i => i.pull_request === undefined && i.body?.includes(marker))
      if (hit) return hit.html_url
      if (items.length < 100) return undefined
    }
    // Never report absence from a truncated lookup: callers treat it as unresolved.
    throw new MarkerScanTruncated(`github findByMarker ${repo}: more than ${MAX_PAGES * 100} items`)
  }

  async exists(repo: string, url: string): Promise<boolean> {
    const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const number = new RegExp(`^https://github\\.com/${escaped}/(?:issues|pull)/(\\d+)`).exec(
      url,
    )?.[1]
    if (!number) return false
    try {
      await this.call(repo, 'GET', `/issues/${number}`)
      return true
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false
      throw error
    }
  }
}

const SLACK_SERVER_ERRORS = new Set([
  '',
  'internal_error',
  'fatal_error',
  'service_unavailable',
  'request_timeout',
])
/** Only definitive rejections are 4xx (failed); server-side errors may have landed → uncertain. */
const slackErrorStatus = (error: string): number =>
  error === 'ratelimited' ? 429 : SLACK_SERVER_ERRORS.has(error) ? 502 : 400
const MARKER_EVENT = 'learnn_operation'
type SlackMessage = { ts: string; metadata?: { event_payload?: { key?: string } } }

/** Slack Web API adapter of the post port; the marker rides in message metadata. */
export class RestSlackPostApi implements SlackPostApi {
  constructor(private readonly opts: { token: string; fetch: Fetch }) {}

  private async call<T>(method: string, params: Record<string, string>, post = false): Promise<T> {
    const query = post ? '' : `?${new URLSearchParams(params).toString()}`
    const res = await this.opts.fetch(`https://slack.com/api/${method}${query}`, {
      method: post ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        ...(post ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(post ? { body: JSON.stringify(params) } : {}),
    })
    if (!res.ok) throw httpError(res.status, `slack ${method}: HTTP ${res.status}`)
    const json = (await res.json()) as T & { ok: boolean; error?: string }
    if (!json.ok)
      throw httpError(slackErrorStatus(json.error ?? ''), `slack ${method}: ${json.error}`)
    return json
  }

  async postMessage(
    channel: string,
    text: string,
    opts: { threadTs?: string | undefined; marker?: string | undefined },
  ): Promise<string> {
    const params = {
      channel,
      text,
      ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
      ...(opts.marker
        ? { metadata: { event_type: MARKER_EVENT, event_payload: { key: opts.marker } } }
        : {}),
    } as unknown as Record<string, string>
    return (await this.call<{ ts: string }>('chat.postMessage', params, true)).ts
  }

  async findByMarker(
    channel: string,
    marker: string,
    threadTs?: string,
  ): Promise<string | undefined> {
    const { messages } = threadTs
      ? await this.call<{ messages: SlackMessage[] }>('conversations.replies', {
          channel,
          ts: threadTs,
          include_all_metadata: 'true',
        })
      : await this.call<{ messages: SlackMessage[] }>('conversations.history', {
          channel,
          include_all_metadata: 'true',
          limit: '100',
        })
    return messages.find(m => m.metadata?.event_payload?.key === marker)?.ts
  }

  async exists(channel: string, ts: string): Promise<boolean> {
    const { messages } = await this.call<{ messages: SlackMessage[] }>('conversations.history', {
      channel,
      latest: ts,
      inclusive: 'true',
      limit: '1',
    })
    return messages[0]?.ts === ts
  }
}

function githubWriteToken(
  env: Readonly<Record<string, string | undefined>>,
  fetch: Fetch,
  provider?: InstallationTokenProvider,
): GitHubTokenSource | undefined {
  if (provider) return repo => provider.token(repo, 'issue-write')
  const id = env['GITHUB_APP_ID']?.trim()
  const privateKey = env['GITHUB_APP_PRIVATE_KEY']?.replaceAll('\\n', '\n').trim()
  if (id === undefined && privateKey === undefined) return env['GITHUB_TOKEN']?.trim()
  const app = new GitHubAppTokenProvider({ id: id ?? '', privateKey: privateKey ?? '', fetch })
  return repo => app.token(repo, 'issue-write')
}

/** Production write connectors by operation type; a tool without its token has none. */
export function writeConnectorsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetch: Fetch,
  provider?: InstallationTokenProvider,
): (operationType: string) => WriteConnector | undefined {
  const githubToken = githubWriteToken(env, fetch, provider)
  const creator = env['GITHUB_CREATOR_LOGIN']?.trim()
  const slackToken = env['SLACK_BOT_TOKEN']?.trim()
  const connectors: WriteConnector[] = []
  if (githubToken)
    connectors.push(
      new GitHubWriteConnector(
        new RestGitHubWriteApi({
          token: githubToken,
          fetch,
          ...(creator && { creator }),
        }),
      ),
    )
  if (slackToken)
    connectors.push(new SlackPostConnector(new RestSlackPostApi({ token: slackToken, fetch })))
  return type => connectors.find(c => c.operations.includes(type))
}
