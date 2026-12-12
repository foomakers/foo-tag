import { memoryTool } from '../propose-memory.js'
import { ANTHROPIC_BETA_HEADER_NAME, MANAGED_AGENTS_BETA_HEADER } from './beta.js'
import {
  ManagedAgentsSessionError,
  type ManagedAgentsEvent,
  type ManagedAgentsSdk,
  type ManagedAgentsSession,
  type SessionDefinition,
} from './sdk.js'

/** The minimal response shape the wrapper consumes — satisfied by the global `fetch`. */
export interface FetchResponse {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
  readonly body: AsyncIterable<Uint8Array> | null
}

export interface FetchInit {
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
}

/** The injectable transport (default: global `fetch`); tests pass a fake to capture requests. */
export type FetchLike = (url: string, init?: FetchInit) => Promise<FetchResponse>

export interface AnthropicManagedAgentsOptions {
  readonly apiKey: string
  readonly agentId: string
  readonly environmentId: string
  /** Managed Agents API base (default Anthropic cloud). */
  readonly baseUrl?: string
  /** Anthropic API version header. */
  readonly anthropicVersion?: string
  /** Transport seam; defaults to the global `fetch`. */
  readonly fetch?: FetchLike
}

const DEFAULT_BASE_URL = 'https://api.anthropic.com'
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'

const defaultFetch: FetchLike = (url, init) => {
  const globalFetch = (globalThis as { fetch?: FetchLike }).fetch
  if (globalFetch === undefined) {
    throw new ManagedAgentsSessionError('no fetch transport available')
  }
  return globalFetch(url, init)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function validSessionId(id: unknown): string {
  if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..') {
    throw new ManagedAgentsSessionError('managed-agents returned an invalid session id')
  }
  return id
}

function eventsPath(id: string): string {
  return `/v1/sessions/${encodeURIComponent(validSessionId(id))}/events`
}

function userMessage(text: string) {
  return { type: 'user.message', content: [{ type: 'text', text }] }
}

type ProposalEvent = Extract<ManagedAgentsEvent, { type: 'memory-proposal' }>

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function requiredCalls(record: Record<string, unknown>): string[] {
  const reason = recordOf(record['stop_reason'])
  return record['type'] === 'session.status_idle' &&
    reason['type'] === 'requires_action' &&
    Array.isArray(reason['event_ids'])
    ? reason['event_ids'].filter((id): id is string => typeof id === 'string')
    : []
}

function memoryCall(record: Record<string, unknown>): ProposalEvent | null {
  return record['name'] === memoryTool.name &&
    typeof record['id'] === 'string' &&
    record['id'] !== ''
    ? { type: 'memory-proposal', id: record['id'], input: record['input'] }
    : null
}

/** Older events omit permission. Dispatch those only when the session requests their results. */
function* pendingCalls(
  raw: unknown,
  pending: Map<string, ProposalEvent>,
): Generator<ProposalEvent> {
  const record = recordOf(raw)
  if (record['type'] === 'agent.custom_tool_use') {
    const call = memoryCall(record)
    if (call) {
      if (record['evaluated_permission'] === undefined) pending.set(call.id, call)
      else pending.delete(call.id)
    }
    return
  }
  for (const id of requiredCalls(record)) {
    const call = pending.get(id)
    if (call) {
      pending.delete(id)
      yield call
    }
  }
}

function agentMessage(content: unknown): ManagedAgentsEvent | null {
  if (!Array.isArray(content)) return null
  const text = content
    .map(recordOf)
    .filter(block => block['type'] === 'text')
    .map(block => str(block['text']))
    .join('')
  return text ? { type: 'output', text } : null
}

function idleEvent(stopReason: unknown): ManagedAgentsEvent | null {
  const reason = recordOf(stopReason)['type']
  switch (reason) {
    case 'end_turn':
      return { type: 'completed' }
    case 'budget_reached':
    case 'retries_exhausted':
    case 'refusal':
      return { type: 'failed', reason }
    default:
      return null
  }
}

function legacyEvent(record: Record<string, unknown>): ManagedAgentsEvent | null {
  switch (record['type']) {
    case 'session.started':
      return { type: 'started' }
    case 'session.input':
      return { type: 'input-received', text: str(record['text']) }
    case 'session.output':
      return { type: 'output', text: str(record['text']) }
    case 'session.stopped':
      return { type: 'stopped' }
    case 'session.completed':
      return { type: 'completed' }
    default:
      return null
  }
}

function sessionError(record: Record<string, unknown>): ManagedAgentsEvent | null {
  const error = recordOf(record['error'])
  if (recordOf(error['retry_status'])['type'] === 'retrying') return null
  return {
    type: 'failed',
    reason: str(error['message']) || str(record['message']) || 'session error',
  }
}

function interruptEvent(record: Record<string, unknown>): ManagedAgentsEvent | null {
  if (record['session_thread_id'] != null || !str(record['processed_at'])) return null
  return { type: 'stopped' }
}

/** Map one raw beta event object onto our event union; unknown shapes are ignored. */
export function toManagedAgentsEvent(raw: unknown): ManagedAgentsEvent | null {
  const record = recordOf(raw)
  switch (record['type']) {
    case 'agent.message':
      return agentMessage(record['content'])
    case 'user.interrupt':
      return interruptEvent(record)
    case 'session.status_idle':
      return idleEvent(record['stop_reason'])
    case 'session.status_terminated':
    case 'session.deleted':
      return { type: 'failed', reason: record['type'] }
    case 'agent.custom_tool_use':
      return record['evaluated_permission'] === 'allow' ? memoryCall(record) : null
    case 'session.error':
      return sessionError(record)
    default:
      return legacyEvent(record)
  }
}

/** Parse a `data:`-framed SSE body into the JSON payloads it carries, in order. */
export async function* parseSseData(body: AsyncIterable<Uint8Array>): AsyncIterable<unknown> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line.startsWith('data:')) {
        const payload = line.slice('data:'.length).trim()
        if (payload.length > 0) yield JSON.parse(payload)
      }
      newline = buffer.indexOf('\n')
    }
  }
}

/**
 * The real Managed Agents SDK wrapper (ADR-004). It pins the beta header
 * `managed-agents-2026-04-01` on EVERY request — the pinned-beta contract test
 * proves it at the request the wrapper actually emits — and never places a
 * credential in the session body (ADR-004 invariant).
 */
export class AnthropicManagedAgentsSdk implements ManagedAgentsSdk {
  private readonly baseUrl: string
  private readonly fetch: FetchLike
  private readonly headers: Record<string, string>

  constructor(private readonly options: AnthropicManagedAgentsOptions) {
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL
    this.fetch = options.fetch ?? defaultFetch
    this.headers = {
      'x-api-key': options.apiKey,
      'anthropic-version': options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION,
      [ANTHROPIC_BETA_HEADER_NAME]: MANAGED_AGENTS_BETA_HEADER,
      'content-type': 'application/json',
    }
  }

  async openSession(definition: SessionDefinition): Promise<ManagedAgentsSession> {
    const { agent, environment } = definition
    const response = await this.post('/v1/sessions', {
      agent: { type: 'agent_with_overrides', id: this.options.agentId, tools: agent.tools },
      environment_id: this.options.environmentId,
      initial_events: [userMessage(agent.prompt)],
      // Repository skills live in the pinned checkout. The API's skills field takes registered IDs.
      resources: [
        {
          type: 'github_repository',
          url: `https://github.com/${environment.repo}`,
          checkout: { type: 'commit', sha: environment.commit },
        },
      ],
    })
    return { sessionId: validSessionId(recordOf(await response.json())['id']) }
  }

  sendEvent(sessionId: string, text: string): Promise<void> {
    return this.send(sessionId, userMessage(text))
  }

  sendToolResult(sessionId: string, id: string, text: string, isError = false): Promise<void> {
    return this.send(sessionId, {
      type: 'user.custom_tool_result',
      custom_tool_use_id: id,
      content: [{ type: 'text', text }],
      ...(isError ? { is_error: true } : {}),
    })
  }

  async *events(sessionId: string): AsyncIterable<ManagedAgentsEvent> {
    const response = await this.get(`${eventsPath(sessionId)}/stream`)
    if (response.body === null) return
    const pending = new Map<string, ProposalEvent>()
    for await (const raw of parseSseData(response.body)) {
      yield* pendingCalls(raw, pending)
      const event = toManagedAgentsEvent(raw)
      if (event !== null) yield event
    }
  }

  closeSession(sessionId: string): Promise<void> {
    return this.send(sessionId, { type: 'user.interrupt' })
  }

  private async send(sessionId: string, event: unknown): Promise<void> {
    await this.post(eventsPath(sessionId), { events: [event] })
  }

  private async post(path: string, body: unknown): Promise<FetchResponse> {
    return this.request(path, { method: 'POST', headers: this.headers, body: JSON.stringify(body) })
  }

  private async get(path: string): Promise<FetchResponse> {
    return this.request(path, { method: 'GET', headers: this.headers })
  }

  private async request(path: string, init: FetchInit): Promise<FetchResponse> {
    const response = await this.fetch(`${this.baseUrl}${path}`, init)
    if (!response.ok) {
      throw new ManagedAgentsSessionError(
        `managed-agents request failed: ${response.status} ${path}`,
      )
    }
    return response
  }
}
