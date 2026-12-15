import { GitHubWriteConnector, type GitHubWriteApi } from './github-write.js'
import { SlackPostConnector, type SlackPostApi } from './slack-post.js'
import type { WriteConnector } from './write.js'

type Fetch = typeof globalThis.fetch

/** An error carrying the HTTP status, read by `classifyWriteError` (4xx except 408/429 → failed). */
const httpError = (status: number | undefined, detail: string): Error =>
  Object.assign(new Error(detail), status === undefined ? {} : { status })

/** GitHub REST adapter of the write port. Lookups list recent items (no search-index lag). */
export class RestGitHubWriteApi implements GitHubWriteApi {
  private readonly base: string
  constructor(private readonly opts: { token: string; fetch: Fetch; baseUrl?: string }) {
    this.base = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.opts.fetch(`${this.base}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${this.opts.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) throw httpError(res.status, `github ${method} ${path}: HTTP ${res.status}`)
    return (await res.json()) as T
  }

  async createIssue(repo: string, title: string, body: string): Promise<string> {
    return (await this.call<{ html_url: string }>('POST', `/repos/${repo}/issues`, { title, body }))
      .html_url
  }

  async commentIssue(repo: string, number: number, body: string): Promise<string> {
    const path = `/repos/${repo}/issues/${number}/comments`
    return (await this.call<{ html_url: string }>('POST', path, { body })).html_url
  }

  async findByMarker(
    repo: string,
    marker: string,
    scope: { issueNumber?: number | undefined },
  ): Promise<string | undefined> {
    type Item = { body?: string | null; html_url: string; pull_request?: unknown }
    const path =
      scope.issueNumber === undefined
        ? `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=100`
        : `/repos/${repo}/issues/${scope.issueNumber}/comments?per_page=100`
    const items = await this.call<Item[]>('GET', path)
    return items.find(i => i.pull_request === undefined && i.body?.includes(marker))?.html_url
  }

  async exists(repo: string, url: string): Promise<boolean> {
    const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const number = new RegExp(`^https://github\\.com/${escaped}/(?:issues|pull)/(\\d+)`).exec(
      url,
    )?.[1]
    if (!number) return false
    try {
      await this.call('GET', `/repos/${repo}/issues/${number}`)
      return true
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false
      throw error
    }
  }
}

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
      throw httpError(json.error === 'ratelimited' ? 429 : 400, `slack ${method}: ${json.error}`)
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

/** Production write connectors by operation type; a tool without its token has none. */
export function writeConnectorsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetch: Fetch,
): (operationType: string) => WriteConnector | undefined {
  const githubToken = env['GITHUB_TOKEN']?.trim()
  const slackToken = env['SLACK_BOT_TOKEN']?.trim()
  const connectors: WriteConnector[] = []
  if (githubToken)
    connectors.push(new GitHubWriteConnector(new RestGitHubWriteApi({ token: githubToken, fetch })))
  if (slackToken)
    connectors.push(new SlackPostConnector(new RestSlackPostApi({ token: slackToken, fetch })))
  return type => connectors.find(c => c.operations.includes(type))
}
