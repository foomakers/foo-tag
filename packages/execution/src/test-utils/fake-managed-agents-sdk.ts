import { AsyncQueue } from '../managed-agents/async-queue.js'
import {
  ManagedAgentsSessionError,
  type ManagedAgentsEvent,
  type ManagedAgentsSdk,
  type ProvisionEnvironmentRequest,
  type HistoryEntry,
  type ManagedAgentsSession,
  type SessionDefinition,
} from '../managed-agents/sdk.js'

interface FakeSession {
  readonly queue: AsyncQueue<ManagedAgentsEvent>
  closed: boolean
  refusal?: number
  /** Every event ever emitted, with a stable id: what a resumed invocation reads back. */
  readonly log: HistoryEntry[]
}

/**
 * In-memory fake Managed Agents SDK: exercises the full session lifecycle —
 * open, send input, stream events, close — with no Anthropic cloud and no beta
 * endpoint, so the `managed-agents` provider is testable with a fake (ADR-004,
 * architecture.md Module Rules). A sent input echoes back as an `output` event;
 * `completeSession` / `failSession` / `dropSession` drive the terminal cases.
 */
export class FakeManagedAgentsSdk implements ManagedAgentsSdk {
  /** Every session definition opened, in order — lets a test assert the session shape. */
  readonly opened: SessionDefinition[] = []
  /** Set to make the next `openSession` throw (session-open-fails edge case). */
  openError: Error | undefined
  beforeNextOpen: (() => Promise<void>) | undefined

  readonly provisionAttempts: ProvisionEnvironmentRequest[] = []
  readonly provisioned: ProvisionEnvironmentRequest[] = []
  missingCloudId: string | undefined
  /** Set to make provisioning throw. */
  provisionError: Error | undefined

  async provisionEnvironment(request: ProvisionEnvironmentRequest): Promise<string> {
    this.provisionAttempts.push(request)
    if (this.provisionError !== undefined) throw this.provisionError
    if (request.cloudId && request.cloudId === this.missingCloudId)
      throw new ManagedAgentsSessionError('missing', 404)
    this.provisioned.push(request)
    return request.cloudId ?? `env_${this.provisioned.length}`
  }

  private readonly sessions = new Map<string, FakeSession>()
  private counter = 0

  async openSession(definition: SessionDefinition): Promise<ManagedAgentsSession> {
    const before = this.beforeNextOpen
    this.beforeNextOpen = undefined
    if (before) await before()
    if (this.openError !== undefined) throw this.openError
    const sessionId = `fake-session-${++this.counter}`
    this.opened.push(definition)
    const queue = new AsyncQueue<ManagedAgentsEvent>()
    const session: FakeSession = { queue, closed: false, log: [] }
    this.sessions.set(sessionId, session)
    this.emit(session, { type: 'started' })
    return { sessionId }
  }

  async sendEvent(sessionId: string, text: string): Promise<void> {
    const session = this.require(sessionId)
    if (session.closed) throw new ManagedAgentsSessionError(`session ${sessionId} is closed`)
    if (session.refusal) throw new ManagedAgentsSessionError('request failed', session.refusal)
    this.emit(session, { type: 'input-received', text })
    this.emit(session, { type: 'output', text: `echo: ${text}` })
  }

  readonly toolResults: { sessionId: string; id: string; text: string; isError: boolean }[] = []

  async sendToolResult(
    sessionId: string,
    id: string,
    text: string,
    isError = false,
  ): Promise<void> {
    this.require(sessionId)
    this.toolResults.push({ sessionId, id, text, isError })
  }

  events(sessionId: string): AsyncIterable<ManagedAgentsEvent> {
    return this.require(sessionId).queue
  }

  async capturePatch(sessionId: string): Promise<string | null> {
    this.require(sessionId)
    return null
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.require(sessionId)
    if (session.closed) return
    session.closed = true
    this.emit(session, { type: 'stopped' })
    session.queue.end()
  }

  /** Refuse further input, as an archived or deleted session does (test helper). */
  refuseSession(sessionId: string, status: number): void {
    this.require(sessionId).refusal = status
  }

  /** End the turn; the session waits, idle, for the next input (test helper). */
  completeTurn(sessionId: string): void {
    this.emit(this.require(sessionId), { type: 'completed' })
  }

  /** Drive a session to clean completion (test helper). */
  completeSession(sessionId: string): void {
    this.terminate(sessionId, { type: 'completed' })
  }

  /** Fail a session mid-run with a reason (stream-interrupted edge case). */
  failSession(sessionId: string, reason: string): void {
    this.terminate(sessionId, { type: 'failed', reason })
  }

  /** Drop a session: end the stream with NO terminal event (dropped-session edge case). */
  dropSession(sessionId: string): void {
    const session = this.require(sessionId)
    if (session.closed) return
    session.closed = true
    session.queue.end()
  }

  /** Emit a free-standing output chunk (streamed-output test helper). */
  emitOutput(sessionId: string, text: string): void {
    this.emit(this.require(sessionId), { type: 'output', text })
  }

  /** A custom tool call awaiting a result (resume-across-invocations test helper). */
  emitToolCall(sessionId: string, id: string, input: unknown): void {
    this.emit(this.require(sessionId), { type: 'memory-proposal', id, input })
  }

  /** A Connector tool call awaiting a result. */
  emitConnectorCall(sessionId: string, id: string, name: string, input: unknown): void {
    this.emit(this.require(sessionId), { type: 'connector-call', id, name, input })
  }

  async readHistory(sessionId: string): Promise<readonly HistoryEntry[]> {
    return [...this.require(sessionId).log]
  }

  private emit(session: FakeSession, event: ManagedAgentsEvent): void {
    session.log.push({ id: `e${session.log.length + 1}`, event })
    session.queue.push(event)
  }

  private terminate(sessionId: string, event: ManagedAgentsEvent): void {
    const session = this.require(sessionId)
    if (session.closed) return
    session.closed = true
    this.emit(session, event)
    session.queue.end()
  }

  private require(sessionId: string): FakeSession {
    const session = this.sessions.get(sessionId)
    if (session === undefined) {
      throw new ManagedAgentsSessionError(`unknown session: ${sessionId}`)
    }
    return session
  }
}
