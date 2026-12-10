import type { FinalResult, IssueLink, RunOutcome } from './result.types.js'

const EMPTY_SUMMARY = 'The run finished with no structured output to report.'

/**
 * Compose the final-result model from a run's structured output (AC-1, PRD AC3).
 * Issue links are flattened from the writes and de-duplicated by URL. An empty
 * outcome still yields a valid model (summary + any links, no attachments).
 */
export function buildFinalResult(outcome: RunOutcome): FinalResult {
  const summary = outcome.summary.trim() || EMPTY_SUMMARY
  const issueLinks = dedupeLinks(
    outcome.writes.flatMap(write => (write.issue ? [write.issue] : [])),
  )
  return {
    summary,
    toolsRead: [...outcome.toolsRead],
    writes: [...outcome.writes],
    issueLinks,
  }
}

function dedupeLinks(links: readonly IssueLink[]): IssueLink[] {
  const seen = new Set<string>()
  const unique: IssueLink[] = []
  for (const link of links) {
    if (seen.has(link.url)) continue
    seen.add(link.url)
    unique.push(link)
  }
  return unique
}
