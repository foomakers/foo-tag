import { type Logger } from '@learnn/shared'
import { type AnthropicClient } from '../coordinator.js'
import { isDeterministicCommand } from './command-gate.js'
import { classifyMention } from './classify.js'

/**
 * The triage routing decision over a stripped mention. `bypass` is a
 * deterministic command (handled by code, no model call); `notice` is a
 * coordinator failure (graceful thread notice); the rest drive the reply.
 */
export type TriageOutcome =
  | { kind: 'bypass' }
  | { kind: 'clarify' }
  | { kind: 'answer' }
  | { kind: 'sandbox-needed'; deferred: string; deferOnly?: true; backlog?: true }
  | { kind: 'mixed'; deferred: string; backlog?: true }
  | { kind: 'notice' }

export interface TriageDeps {
  anthropic: AnthropicClient
  logger: Logger
  chatOnly?: boolean
  history?: readonly string[] | undefined
  connectors?: readonly string[] | undefined
  writes?: readonly string[] | undefined
}

/**
 * Triage a free-text mention into a routing outcome and record the decision
 * (structured log, for the triage-efficiency KPI). Deterministic commands and
 * empty mentions never reach the model; ambiguous/low-confidence requests and
 * any error default to the safer, read-only outcome.
 */
export async function triageMention(
  deps: TriageDeps,
  text: string,
  correlation: { eventId: string },
): Promise<TriageOutcome> {
  const outcome = await decide(deps, text)
  deps.logger.info(
    { event: 'triage.decision', outcome: outcome.kind, eventId: correlation.eventId },
    'triage decision',
  )
  return outcome
}

async function decide(
  { anthropic, chatOnly, history, connectors, writes }: TriageDeps,
  text: string,
): Promise<TriageOutcome> {
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'clarify' }
  if (isDeterministicCommand(trimmed)) return { kind: 'bypass' }

  const classification = await classifyMention(anthropic, trimmed, undefined, {
    chatOnly,
    history,
    connectors,
    writes,
  })
  switch (classification.kind) {
    case 'answerable':
      return { kind: 'answer' }
    case 'needs-sandbox':
      return {
        kind: 'sandbox-needed',
        deferred: classification.deferred,
        ...(classification.backlog && { backlog: classification.backlog }),
        ...(classification.confidence === 'low' && { deferOnly: true as const }),
      }
    case 'mixed':
      return {
        kind: 'mixed',
        deferred: classification.deferred,
        ...(classification.backlog && { backlog: classification.backlog }),
      }
    case 'error':
      return { kind: 'notice' }
  }
}
