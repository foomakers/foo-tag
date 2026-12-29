import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { memoryTool } from '../propose-memory.js'
import { PromptDeliveryUnknownError } from '../sandbox-provider.js'
import { ANTHROPIC_BETA_HEADER_NAME, MANAGED_AGENTS_BETA_HEADER } from './beta.js'
import { cloudNetworking, type CloudNetworking } from './networking.js'
import { captureCommand, downloadPatch, PATCH_MOUNT, uploadPatch } from './patch.js'
import {
  ManagedAgentsSessionError,
  type HistoryEntry,
  type ManagedAgentsEvent,
  type ManagedAgentsSdk,
  type ManagedAgentsSession,
  type ProvisionEnvironmentRequest,
  type SessionDefinition,
  type ToolCall,
} from './sdk.js'

/** The minimal response shape the wrapper consumes — satisfied by the global `fetch`. */
export interface FetchResponse {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
  readonly body: AsyncIterable<Uint8Array> | null
}

export interface FetchInit {
  readonly signal?: AbortSignal
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string | FormData
}

/** The injectable transport (default: global `fetch`); tests pass a fake to capture requests. */
export type FetchLike = (url: string, init?: FetchInit) => Promise<FetchResponse>

export interface AnthropicManagedAgentsOptions {
  readonly apiKey: string
  readonly agentId: string
  readonly environmentId: string
  /** Repository-scoped read grant for private checkouts only. */
  readonly githubReadToken?: string | ((repo: string) => Promise<string | undefined>) | undefined
  /** Managed Agents API base (default Anthropic cloud). */
  readonly baseUrl?: string
  /** Anthropic API version header. */
  readonly anthropicVersion?: string
  /** Transport seam; defaults to the global `fetch`. */
  readonly fetch?: FetchLike
}

export const DEFAULT_BASE_URL = 'https://api.anthropic.com'
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'

export const defaultFetch: FetchLike = (url, init) => {
  const globalFetch = (globalThis as { fetch?: FetchLike }).fetch
  if (globalFetch === undefined) {
    throw new ManagedAgentsSessionError('no fetch transport available')
  }
  return globalFetch(url, init)
}

export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined
}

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

function toolCall({ id, name, input }: Record<string, unknown>): ToolCall | null {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) return null
  return name === memoryTool.name
    ? { type: 'memory-proposal', id, input }
    : { type: 'connector-call', id, name, input }
}

/** Older events omit permission. Dispatch those only when the session requests their results. */
function* pendingCalls(raw: unknown, pending: Map<string, ToolCall>): Generator<ToolCall> {
  const record = recordOf(raw)
  if (record['type'] === 'agent.custom_tool_use') {
    const call = toolCall(record)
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

function userMessage(text: string) {
  return { type: 'user.message', content: [{ type: 'text', text }] }
}

function message(
  content: unknown,
  source: 'user.message' | 'agent.message',
): ManagedAgentsEvent | null {
  if (!Array.isArray(content)) return null
  let text = ''
  for (const block of content) {
    const value = field(block, 'text')
    if (field(block, 'type') === 'text' && typeof value === 'string') text += value
  }
  if (!text) return null
  return { type: source === 'user.message' ? 'input-received' : 'output', text }
}

function idle(reason: unknown): ManagedAgentsEvent | null {
  const type = field(reason, 'type')
  if (type === 'end_turn') return { type: 'completed' }
  if (type === 'requires_action') return null
  return { type: 'failed', reason: typeof type === 'string' ? type : 'invalid stop reason' }
}

function sessionError(error: unknown): ManagedAgentsEvent | null {
  const type = field(error, 'type')
  const retrying = field(field(error, 'retry_status'), 'type') === 'retrying'
  // An absent repository invalidates the run even if the agent keeps working.
  if (retrying && typeof type === 'string' && !type.startsWith('repository_')) return null
  const reason = field(error, 'message')
  return { type: 'failed', reason: typeof reason === 'string' ? reason : 'session error' }
}

function waitsOnAction(raw: unknown): boolean {
  return (
    field(raw, 'type') === 'session.status_idle' &&
    field(field(raw, 'stop_reason'), 'type') === 'requires_action'
  )
}

/** Map one raw beta event object onto our event union; unknown shapes are ignored. */
export function toManagedAgentsEvent(raw: unknown): ManagedAgentsEvent | null {
  const type = field(raw, 'type')
  switch (type) {
    case 'session.status_running':
      return { type: 'started' }
    case 'user.message':
    case 'agent.message':
      return message(field(raw, 'content'), type)
    case 'user.interrupt':
      return field(raw, 'session_thread_id') == null ? { type: 'stopped' } : null
    case 'session.status_idle':
      return idle(field(raw, 'stop_reason'))
    default:
      return sessionEvent(raw, type)
  }
}

function sessionEvent(raw: unknown, type: unknown): ManagedAgentsEvent | null {
  switch (type) {
    case 'session.deleted':
    case 'session.status_terminated':
      return { type: 'failed', reason: type }
    case 'agent.custom_tool_use':
      return field(raw, 'evaluated_permission') === 'allow' ? toolCall(recordOf(raw)) : null
    case 'session.error':
      return sessionError(field(raw, 'error'))
    default:
      return null
  }
}

function sessionAgent(id: string, { tools, model, pluginSkills }: SessionDefinition['agent']) {
  const skills = pluginSkills?.map(({ skillId, version }) => ({
    ...{ type: 'custom', skill_id: skillId, version },
  }))
  return tools || model || skills ? { type: 'agent_with_overrides', id, tools, model, skills } : id
}

/** The API may return the hosts in another order. */
function sameNetworking(applied: unknown, asked: CloudNetworking): boolean {
  const sorted = (networking: unknown) => {
    const hosts = field(networking, 'allowed_hosts')
    return Array.isArray(hosts)
      ? { ...recordOf(networking), allowed_hosts: [...hosts].sort() }
      : networking
  }
  return isDeepStrictEqual(sorted(applied), sorted(asked))
}

const setupStops = new Set([
  'agent.custom_tool_use',
  'agent.mcp_tool_use',
  'session.error',
  'session.status_terminated',
  'session.deleted',
  'user.interrupt',
])

// Only the server's result for the exact foreground command can confirm setup.
function confirmedStep(events: unknown[], command: string) {
  const steps: Record<string, unknown>[] = []
  for (const raw of events) {
    const event = recordOf(raw)
    const type = event['type']
    if (typeof type !== 'string' || setupStops.has(type))
      throw new ManagedAgentsSessionError('setup interrupted')
    if (['agent.tool_use', 'agent.tool_result'].includes(type)) steps.push(event)
    if (type === 'session.status_idle') {
      const id = event['id']
      if (
        typeof id === 'string' &&
        toManagedAgentsEvent(raw)?.type === 'completed' &&
        setupSucceeded(steps, command)
      )
        return { cursor: id, content: field(steps[1], 'content') }
      throw new ManagedAgentsSessionError('unconfirmed setup')
    }
  }
  return undefined
}

function setupSucceeded(steps: Record<string, unknown>[], command: string) {
  const [call, result] = steps
  if (!call || !result || steps.length !== 2) return false
  const id = call['id']
  return (
    call['type'] === 'agent.tool_use' &&
    typeof id === 'string' &&
    id !== '' &&
    isSetupCall(call['name'], call['input'], command) &&
    result['type'] === 'agent.tool_result' &&
    result['tool_use_id'] === id &&
    result['is_error'] === false
  )
}

function isSetupCall(name: unknown, input: unknown, command: string) {
  const args = recordOf(input)
  return (
    name === 'bash' &&
    args['command'] === command &&
    Object.keys(args).every(key => ['command', 'description', 'timeout'].includes(key))
  )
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
 * proves it at the request the wrapper actually emits. Only the repository
 * resource can receive a clone grant. Service secrets stay outside the sandbox.
 */
export class AnthropicManagedAgentsSdk implements ManagedAgentsSdk {
  private readonly baseUrl: string
  private readonly fetch: FetchLike
  private readonly headers: Record<string, string>

  constructor(private readonly options: AnthropicManagedAgentsOptions) {
    if (!options.agentId || !options.environmentId) {
      throw new ManagedAgentsSessionError('Managed Agents requires an agent and environment ID')
    }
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
    const { repo, commit, cloudId } = definition.environment
    const { patchFileId } = definition
    const grant = this.options.githubReadToken
    const token = typeof grant === 'function' ? await grant(repo) : grant
    const response = await this.post('/v1/sessions', {
      agent: sessionAgent(this.options.agentId, definition.agent),
      environment_id: cloudId ?? this.options.environmentId,
      resources: [
        {
          type: 'github_repository',
          url: `https://github.com/${repo}`,
          checkout: { type: 'commit', sha: commit },
          authorization_token: token,
        },
        ...(patchFileId ? [{ type: 'file', file_id: patchFileId, mount_path: PATCH_MOUNT }] : []),
      ],
    })
    const sessionId = field(await response.json(), 'id')
    if (
      typeof sessionId !== 'string' ||
      !sessionId.trim() ||
      sessionId === '.' ||
      sessionId === '..'
    ) {
      throw new ManagedAgentsSessionError('managed-agents open returned no session id')
    }
    return { sessionId }
  }

  async provisionEnvironment({
    cloudId,
    name,
    network,
  }: ProvisionEnvironmentRequest): Promise<string> {
    const networking = cloudNetworking(network)
    const path = cloudId ? `/v1/environments/${encodeURIComponent(cloudId)}` : '/v1/environments'
    const response = await this.post(path, { name, config: { type: 'cloud', networking } })
    const answer = await response.json()
    const id = field(answer, 'id')
    const applied = field(field(answer, 'config'), 'networking')
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      (cloudId !== undefined && id !== cloudId) ||
      !sameNetworking(applied, networking)
    ) {
      throw new ManagedAgentsSessionError('managed-agents did not apply the network rules')
    }
    return id
  }

  async sendEvent(sessionId: string, text: string): Promise<void> {
    await this.post(eventsPath(sessionId), {
      events: [userMessage(text)],
    })
  }

  async sendToolResult(
    sessionId: string,
    id: string,
    text: string,
    isError = false,
  ): Promise<void> {
    await this.post(eventsPath(sessionId), {
      events: [
        {
          type: 'user.custom_tool_result',
          custom_tool_use_id: id,
          content: [{ type: 'text', text }],
          ...(isError ? { is_error: true } : {}),
        },
      ],
    })
  }

  async *events(sessionId: string): AsyncIterable<ManagedAgentsEvent> {
    yield* await this.startTurn(sessionId)
  }

  async startTurn(
    sessionId: string,
    prompt?: string,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<ManagedAgentsEvent>> {
    const response = await this.request(eventsPath(sessionId) + '/stream', {
      method: 'GET',
      headers: this.headers,
      ...(signal && { signal }),
    })
    if (!response.body) {
      if (prompt === undefined) return (async function* () {})()
      throw new ManagedAgentsSessionError('session stream unavailable')
    }
    // The stream doesn't replay checkout errors from before the subscription was ready.
    const failure = prompt === undefined ? null : await this.setupFailure(sessionId)
    if (!failure && prompt !== undefined) await this.sendInitialPrompt(sessionId, prompt)
    return this.decode(response.body, failure)
  }

  private async sendInitialPrompt(sessionId: string, prompt: string): Promise<void> {
    try {
      await this.sendEvent(sessionId, prompt)
    } catch (error) {
      // Only an explicit rejection rules out a turn starting before the reply was lost.
      const status = error instanceof ManagedAgentsSessionError ? error.reason : undefined
      if (
        typeof status === 'number' &&
        [400, 401, 403, 404, 409, 410, 413, 422, 429].includes(status)
      ) {
        throw error
      }
      throw new PromptDeliveryUnknownError('Prompt delivery unconfirmed', { cause: error })
    }
  }

  private async historyPage(path: string, signal?: AbortSignal): Promise<unknown> {
    try {
      const response = await this.request(path, {
        method: 'GET',
        headers: this.headers,
        ...(signal && { signal }),
      })
      return await response.json()
    } catch {
      // Startup errors reach the channel. Keep the request URL and response body private.
      throw new ManagedAgentsSessionError('could not read session history')
    }
  }

  private async setupFailure(sessionId: string): Promise<ManagedAgentsEvent | null> {
    const path = eventsPath(sessionId)
    const query = new URLSearchParams({ 'types[]': 'session.error' })
    const seen = new Set<string>()
    for (;;) {
      const page = await this.historyPage(`${path}?${query}`)
      const data = field(page, 'data')
      if (!Array.isArray(data)) throw new ManagedAgentsSessionError('invalid session history')
      for (const raw of data) {
        const failure = historyError(raw)
        if (failure) return failure
      }
      const next = field(page, 'next_page')
      if (next === null || next === undefined) return null
      if (typeof next !== 'string' || !next || seen.has(next)) {
        throw new ManagedAgentsSessionError('invalid session history cursor')
      }
      seen.add(next)
      query.set('page', next)
    }
  }

  private async *decode(
    body: AsyncIterable<Uint8Array>,
    failure: ManagedAgentsEvent | null,
  ): AsyncIterable<ManagedAgentsEvent> {
    if (failure?.type === 'failed') {
      yield { ...failure, beforeTurn: true }
      return
    }
    const decoder = rawDecoder()
    for await (const raw of parseSseData(body)) yield* decoder(raw)
  }

  async runSetup(sessionId: string, command: string): Promise<string> {
    return (await this.runStep(sessionId, command, AbortSignal.timeout(60_000))).cursor
  }

  private files(signal: AbortSignal): FetchLike {
    // Files API with session scoping. FormData must supply its own multipart boundary.
    const headers = {
      'x-api-key': this.options.apiKey,
      'anthropic-version': '2026-10-21',
      [ANTHROPIC_BETA_HEADER_NAME]: MANAGED_AGENTS_BETA_HEADER,
    }
    return (path, init) => this.request(path, { ...init, headers, signal })
  }

  async uploadPatch(patch: string) {
    return uploadPatch(this.files(AbortSignal.timeout(60_000)), patch)
  }

  async capturePatch(sessionId: string, baseCommit: string, maxBytes: number) {
    const file = `${randomUUID()}.patch`
    const command = captureCommand(baseCommit, file, maxBytes)
    const signal = AbortSignal.timeout(60_000)
    const { content } = await this.runStep(sessionId, command, signal, true)
    const output = message(content, 'agent.message')
    if (output?.type !== 'output') throw new ManagedAgentsSessionError('Missing patch digest')
    return downloadPatch(this.files(signal), sessionId, {
      file,
      digest: output.text.trim(),
      maxBytes,
    })
  }

  private async runStep(
    sessionId: string,
    command: string,
    signal: AbortSignal,
    continued = false,
  ) {
    const prompt = `Run only this exact foreground Bash command in the repository, then end the turn:\n\n${command}`
    await this.request(eventsPath(sessionId), {
      method: 'POST',
      headers: this.headers,
      signal,
      body: JSON.stringify({ events: [userMessage(prompt)] }),
    })
    for (;;) {
      const history = await this.rawHistory(sessionId, signal)
      // Capture commands carry a unique filename. An older turn cannot confirm this step.
      const start = continued
        ? history.findIndex(raw => {
            const event = toManagedAgentsEvent(raw)
            return event?.type === 'input-received' && event.text === prompt
          })
        : 0
      const step = start >= 0 && confirmedStep(history.slice(start), command)
      if (step) return step
      await sleep(1000, undefined, { signal })
    }
  }

  async readHistory(sessionId: string): Promise<readonly HistoryEntry[]> {
    const decoder = rawDecoder()
    const events = await this.rawHistory(sessionId)
    return events.flatMap<HistoryEntry>(raw => historyEntries(raw, decoder))
  }

  private async rawHistory(sessionId: string, signal?: AbortSignal) {
    const path = eventsPath(sessionId)
    const entries: unknown[] = []
    const query = new URLSearchParams()
    const seen = new Set<string>()
    for (;;) {
      const page = await this.historyPage(query.size ? `${path}?${query}` : path, signal)
      const data = field(page, 'data')
      if (!Array.isArray(data)) throw new ManagedAgentsSessionError('invalid session history')
      entries.push(...data)
      const next = field(page, 'next_page')
      if (next === null || next === undefined) return entries
      if (typeof next !== 'string' || !next || seen.has(next)) {
        throw new ManagedAgentsSessionError('invalid session history cursor')
      }
      seen.add(next)
      query.set('page', next)
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.post(eventsPath(sessionId), { events: [{ type: 'user.interrupt' }] })
  }

  private async post(path: string, body: unknown): Promise<FetchResponse> {
    return this.request(path, { method: 'POST', headers: this.headers, body: JSON.stringify(body) })
  }

  private async request(path: string, init: FetchInit): Promise<FetchResponse> {
    const response = await this.fetch(`${this.baseUrl}${path}`, init)
    if (!response.ok) {
      throw new ManagedAgentsSessionError(
        `managed-agents request failed: ${response.status} ${path}`,
        response.status,
      )
    }
    return response
  }
}

/**
 * One decoder per read: tool calls without a permission are matched to the idle event that
 * requests their results, and a requires_action with no tool call at all is a failure.
 */
function rawDecoder(): (raw: unknown) => ManagedAgentsEvent[] {
  const pending = new Map<string, ToolCall>()
  let sawCall = false
  return raw => {
    sawCall ||= field(raw, 'type') === 'agent.custom_tool_use'
    const calls = [...pendingCalls(raw, pending)]
    // An idle that only waits on a dispatched tool result is not a failure.
    if (calls.length) return calls
    const event = toManagedAgentsEvent(raw)
    if (event !== null) return [event]
    return !sawCall && waitsOnAction(raw) ? [{ type: 'failed', reason: 'requires_action' }] : []
  }
}

/** A raw event may carry several tool calls; each gets a deterministic id (`<id>`, `<id>#1`...). */
function historyEntries(raw: unknown, decode: (raw: unknown) => ManagedAgentsEvent[]) {
  const id = field(raw, 'id')
  if (typeof id !== 'string' || !id) {
    throw new ManagedAgentsSessionError('invalid session history entry')
  }
  const events = decode(raw)
  if (!events.length) return [{ id, event: null }]
  return events.map((event, index) => ({ id: index ? `${id}#${index}` : id, event }))
}

function historyError(raw: unknown): ManagedAgentsEvent | null {
  // Unlike the live stream, filtered history must contain only session errors.
  const error = field(raw, 'error')
  const type = field(error, 'type')
  if (
    field(raw, 'type') !== 'session.error' ||
    typeof type !== 'string' ||
    !type ||
    type.trim() !== type
  ) {
    throw new ManagedAgentsSessionError('invalid session history entry')
  }
  return sessionError(error)
}

function eventsPath(sessionId: string): string {
  return `/v1/sessions/${encodeURIComponent(sessionId)}/events`
}
