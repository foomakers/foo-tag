import type { BacklogIssue, BacklogApi, IssueState, RepoRef } from '@learnn/connectors'
import type { Logger } from '@learnn/shared'

/** A parsed backlog question: a specific issue, or a filtered listing. */
export interface BacklogQuery {
  /** Set when the question names a specific issue: number (`#12`, `issue 12`) or identifier (`ENG-123`). */
  issueNumber?: number | string
  /** Listing state; defaults to `open`. */
  state: IssueState | 'all'
  /** Priority/label filters extracted from the question. */
  labels: string[]
  /** True when the question also asks for a write or a sandbox action. */
  write: boolean
}

const ISSUE_REF = /(?:#|\bissue\s+)(\d+)/i
// Tracker-native identifier (`ENG-123`): only for the configured team key, so `SHA-256`/`UTF-8` never match.
const trackerId = (teamKey?: string) =>
  teamKey ? new RegExp(`\\b(${teamKey.replace(/[^A-Za-z0-9]/g, '')}-\\d+)\\b`) : undefined
const PRIORITY_LABEL = /\bP[0-2]\b/gi
// Mutation / sandbox verbs — `close` matches but `closed` does not (word boundary).
// Ambiguous read verbs ('update', 'run') are excluded here: they lead plain read
// requests ('update me on open issues') that must not trigger the decline note (r0-4).
const WRITE_INTENT =
  /\b(create|creating|close|closing|delete|deleting|remove|edit|editing|assign|comment|merge|reopen|relabel|execute|deploy|sandbox|write)\b/i
// Ambiguous verbs are a genuine write only when they govern a mutation: 'update'/
// 'updating' driving a state change ('… to closed/open') or 'run' heading an
// imperative action ('run the migration'). Read-noun uses ('an update on #12',
// 'any update on #12?', 'update me on …', 'a run-down on #12') carry no such target
// and stay plain reads even paired with an issue ref (r1-2). The gerund 'updating'
// is listed since \bupdate\b does not match it (word boundary) (r1-1).
const AMBIGUOUS_WRITE_INTENT =
  /\b(?:update|updating)\b.*\bto\s+(?:open|closed|done|in[- ]?progress)\b|\brun\s+the\s+\w+/i
const BACKLOG_TOPIC = /\b(issue|issues|backlog|project|milestone|ticket|tickets|stories|story)\b/i

/** True when the text looks like a question about the repository's backlog. */
export function isBacklogQuestion(text: string, teamKey?: string): boolean {
  return ISSUE_REF.test(text) || !!trackerId(teamKey)?.test(text) || BACKLOG_TOPIC.test(text)
}

function issueRef(text: string, teamKey?: string): number | string | undefined {
  const id = trackerId(teamKey)?.exec(text)?.[1]
  if (id) return id
  const match = ISSUE_REF.exec(text)
  return match ? Number(match[1]) : undefined
}

/** Parse a backlog question into a connector query (deterministic, no model). */
export function parseBacklogQuery(text: string, teamKey?: string): BacklogQuery {
  const ref = issueRef(text, teamKey)
  const state: IssueState | 'all' = /\bclosed\b/i.test(text)
    ? 'closed'
    : /\ball\b/i.test(text)
      ? 'all'
      : 'open'
  const labels = Array.from(new Set((text.match(PRIORITY_LABEL) ?? []).map(l => l.toUpperCase())))
  if (/\bbug\b/i.test(text)) labels.push('bug')
  const write = WRITE_INTENT.test(text) || (AMBIGUOUS_WRITE_INTENT.test(text) && ref !== undefined)
  const query: BacklogQuery = { state, labels, write }
  if (ref !== undefined) query.issueNumber = ref
  return query
}

/** Dependencies for answering a backlog question from live PM-tool data. */
export interface BacklogAnswerDeps {
  backlog: BacklogApi
  repo: RepoRef
  botName: string
  /**
   * Optional logger seam. When present, an `unavailable` PM-tool read emits one
   * diagnostic entry carrying the transport detail so operators can trace
   * auth/rate-limit/timeout failures; pino redaction keeps credentials out of it.
   */
  logger?: Logger
}

/** Cap on the number of listed items shown in a single reply (boundary). */
const MAX_LISTED = 15

const DECLINE_WRITE =
  "I can only read the backlog — writes and sandbox actions aren't available yet. Here's what I found:\n\n"

function repoLabel(repo: RepoRef): string {
  return `${repo.owner}/${repo.name}`
}

function backlogError(botName: string): string {
  return `${botName} couldn't reach the backlog right now. Please try again.`
}

/** Record one redacted diagnostic entry for an unavailable PM-tool read. */
function logUnavailable(deps: BacklogAnswerDeps, detail?: string): void {
  deps.logger?.error({ detail }, 'backlog connector unavailable')
}

/** Native identifier; a numeric one (GitHub) keeps its `#` prefix. */
function displayId(issue: BacklogIssue): string {
  return /^\d+$/.test(issue.identifier) ? `#${issue.identifier}` : issue.identifier
}

function formatItem(issue: BacklogIssue): string {
  return `• ${displayId(issue)} — ${issue.title} (${issue.state})`
}

function formatSingle(issue: BacklogIssue): string {
  const labels = issue.labels.length > 0 ? ` [${issue.labels.join(', ')}]` : ''
  return `${displayId(issue)} — ${issue.title} (${issue.state})${labels}`
}

/** Describe the assumed filter so an ambiguous question reports what was read. */
function describeFilter(query: BacklogQuery): string {
  const parts: string[] = []
  if (query.state !== 'all') parts.push(query.state)
  parts.push(...query.labels)
  return parts.join(' ')
}

function formatList(issues: BacklogIssue[], query: BacklogQuery): string {
  const shown = issues.slice(0, MAX_LISTED).map(formatItem)
  const more = issues.length > MAX_LISTED ? [`…and ${issues.length - MAX_LISTED} more.`] : []
  const descriptor = describeFilter(query)
  const plural = issues.length === 1 ? '' : 's'
  const header = `Found ${issues.length} ${descriptor ? `${descriptor} ` : ''}issue${plural}:`
  return [header, ...shown, ...more].join('\n')
}

/**
 * Answer a backlog question grounded strictly in live PM-tool data: it lists
 * matching issues (title, number, status), states plainly when nothing matched,
 * declines the write/sandbox part when asked, and reports an outage without
 * fabricating items (AC-1..4).
 */
export async function answerBacklog(deps: BacklogAnswerDeps, query: BacklogQuery): Promise<string> {
  return (await readBacklogAnswer(deps, query)).text
}

export async function readBacklogAnswer(
  deps: BacklogAnswerDeps,
  query: BacklogQuery,
): Promise<{ text: string; answered: boolean }> {
  const prefix = query.write ? DECLINE_WRITE : ''
  if (query.issueNumber !== undefined) {
    const result = await deps.backlog.getIssue(deps.repo, query.issueNumber)
    if (!result.ok) {
      logUnavailable(deps, result.detail)
      return { text: backlogError(deps.botName), answered: false }
    }
    if (result.value === null) {
      return {
        text: `${prefix}No issue ${typeof query.issueNumber === 'number' ? '#' : ''}${query.issueNumber} found in ${repoLabel(deps.repo)}.`,
        answered: !query.write,
      }
    }
    return { text: prefix + formatSingle(result.value), answered: !query.write }
  }
  const result = await deps.backlog.listIssues(deps.repo, {
    state: query.state,
    labels: query.labels,
  })
  if (!result.ok) {
    logUnavailable(deps, result.detail)
    return { text: backlogError(deps.botName), answered: false }
  }
  if (result.value.length === 0) {
    return {
      text: `${prefix}No matching issues found in ${repoLabel(deps.repo)}.`,
      answered: !query.write,
    }
  }
  return { text: prefix + formatList(result.value, query), answered: !query.write }
}
