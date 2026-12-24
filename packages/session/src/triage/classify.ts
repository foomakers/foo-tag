import { BudgetRefusal, type AnthropicClient } from '../coordinator.js'

export type Confidence = 'high' | 'low'

/**
 * The coordinator's triage verdict. `error` is a failed/timed-out model call,
 * kept distinct from `needs-sandbox` so the router can post a graceful notice
 * instead of a deferral (edge case: coordinator failure, read-only posture).
 */
export type Classification =
  | { kind: 'answerable'; confidence: Confidence }
  | { kind: 'needs-sandbox'; confidence: Confidence; deferred: string; backlog?: true }
  | { kind: 'mixed'; confidence: Confidence; deferred: string; backlog?: true }
  | { kind: 'error' }

/** What the bot cannot do read-only, when the model names nothing specific. */
const DEFAULT_DEFERRED =
  'work beyond read-only answering (e.g. code changes, running a repository skill, or writes to external tools)'

interface ClassificationContext {
  chatOnly?: boolean | undefined
  history?: readonly string[] | undefined
  connectors?: readonly string[] | undefined
  /** Writes the admin enabled, as `<connector>.<tool>`. */
  writes?: readonly string[] | undefined
}

const CLASSIFY_PROMPT = (
  mention: string,
  { chatOnly, history, connectors, writes }: ClassificationContext,
): string =>
  [
    'You are the triage step of a read-only assistant. Classify the request as one of:',
    ...(chatOnly
      ? [
          'This channel has no repository, backlog access, sandbox, skills, or memory tools.',
          '- "answerable": fully answerable using general knowledge or text supplied in the conversation;',
          '- "needs-sandbox": needs repository access, backlog data, skills, code changes, or other tools;',
          '- "mixed": has a general question you can answer and a separate part that needs unavailable access or tools.',
          'Set "backlog" to true if the deferred part needs data from the issue tracker. Otherwise omit it.',
          'Requests to summarize or get an update on an issue (e.g. #12 or TEAM-12) need tracker data even when they do not say "backlog". A CSS color (e.g. #123 or #2563eb) is not an issue reference.',
        ]
      : [
          '- "answerable": fully answerable read-only from the GitHub API, the PM tool, or a local repository copy;',
          'Suggesting a repository memory change for human review is answerable. Applying it requires a sandbox.',
          '- "needs-sandbox": needs work beyond read-only answering (code changes, running a skill, writes to external tools);',
          '- "mixed": one part is answerable read-only and another part needs a sandbox.',
        ]),
    ...(connectors?.length
      ? [
          writes?.length
            ? `Connectors enabled for this channel: ${connectors.join(', ')}. A request to read data those tools hold is "answerable", also when a rule above says otherwise. The admin enabled these write tools: ${writes.join(', ')}. A request that one of these tools covers is also "answerable", whatever a rule above says; other writes to the Connectors are not.`
            : `Read-only Connectors enabled for this channel: ${connectors.join(', ')}. A request to read data those tools hold is "answerable", also when a rule above says otherwise; writes to them are not.`,
        ]
      : []),
    `Reply with ONLY a JSON object: {"verdict": "answerable"|"needs-sandbox"|"mixed", "confidence": "high"|"low", "deferred": "<short phrase naming what cannot be done read-only, omit for answerable>"${chatOnly ? ', "backlog": true' : ''}}.`,
    'If you cannot classify confidently, use confidence "low".',
    '',
    ...(history?.length
      ? [`Earlier messages, for context only (JSON array): ${JSON.stringify(history)}`, '']
      : []),
    `Request: ${mention}`,
  ].join('\n')

/**
 * Model-based triage classifier (Session coordinator). Calls the Anthropic
 * coordinator directly, bounds it with a timeout, and fails closed: an
 * ambiguous/low-confidence answerable verdict becomes `needs-sandbox`, an
 * unparseable response becomes `needs-sandbox`, and a failed/timed-out call
 * becomes `error`. Pure decision — no answering, no sandbox, no writes.
 */
export async function classifyMention(
  client: AnthropicClient,
  mention: string,
  timeoutMs = 10_000,
  context: ClassificationContext = {},
): Promise<Classification> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    // Keep the coordinator occupied through cancellation, even for a late reply.
    const raw = await client.complete(CLASSIFY_PROMPT(mention, context), controller.signal)
    return controller.signal.aborted
      ? { kind: 'error' }
      : parseVerdict(raw, context.chatOnly ?? false)
  } catch (error) {
    if (error instanceof BudgetRefusal) throw error
    return { kind: 'error' }
  } finally {
    clearTimeout(timer)
  }
}

function label(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

function parseDeferral(parsed: Record<string, unknown>, chatOnly: boolean) {
  const named = parsed['deferred']
  return {
    deferred: typeof named === 'string' && named.trim() !== '' ? named.trim() : DEFAULT_DEFERRED,
    ...(chatOnly && parsed['backlog'] === true && { backlog: true as const }),
  }
}

function parseVerdict(raw: string, chatOnly: boolean): Classification {
  const parsed = extractJson(raw)
  if (parsed === null)
    return { kind: 'needs-sandbox', confidence: 'low', deferred: DEFAULT_DEFERRED }

  const verdict = label(parsed['verdict'])
  const confidence: Confidence = label(parsed['confidence']) === 'high' ? 'high' : 'low'

  // Answerable holds only at high confidence; anything else fails closed.
  if (verdict === 'answerable' && confidence === 'high') return { kind: 'answerable', confidence }
  const deferral = parseDeferral(parsed, chatOnly)
  if (verdict === 'mixed') return { kind: 'mixed', confidence, ...deferral }
  // Only a standalone JSON object can start a job. Wrapped verdicts can still guide the reply.
  if (verdict === 'needs-sandbox')
    return {
      kind: 'needs-sandbox',
      confidence: isStandaloneObject(raw) ? confidence : 'low',
      ...deferral,
    }
  return { kind: 'needs-sandbox', confidence: 'low', deferred: deferral.deferred }
}

function isStandaloneObject(raw: string): boolean {
  return raw.trimStart().startsWith('{') && raw.trimEnd().endsWith('}')
}

/** Extract the first JSON object from a model response, tolerant of surrounding prose. */
function extractJson(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) return null
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1))
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}
