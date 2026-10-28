import { isBacklogQuestion, parseBacklogQuery, type BacklogQuery } from './backlog.js'

export interface TriageInput {
  /** The user's message, with the bot mention already stripped. */
  text: string
}

/**
 * Triage routes a mention: a backlog question (read-only PM-tool query, no
 * sandbox) goes to the connector-grounded answer; anything else is a direct
 * answer. A write/sandbox request is still routed to `backlog` — the backlog
 * answer declines the write part and answers the read-only portion (AC-4).
 */
export type TriageDecision = { kind: 'answer' } | { kind: 'backlog'; query: BacklogQuery }

/** Decide how to handle the (mention-stripped) message text. */
export function triage(input: TriageInput): TriageDecision {
  if (isBacklogQuestion(input.text)) {
    return { kind: 'backlog', query: parseBacklogQuery(input.text) }
  }
  return { kind: 'answer' }
}
