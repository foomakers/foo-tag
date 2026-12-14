import { AsyncQueue } from '../managed-agents/async-queue.js'
import {
  ManagedAgentsSessionError,
  type ManagedAgentsEvent,
  type ManagedAgentsSdk,
  type ManagedAgentsSession,
  type SessionDefinition,
} from '../managed-agents/sdk.js'

interface FakeSession {
  readonly queue: AsyncQueue<ManagedAgentsEvent>
  closed: boolean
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

  private readonly sessions = new Map<string, FakeSession>()
  private counter = 0

  async openSession(definition: SessionDefinition): Promise<ManagedAgentsSession> {
    if (this.openError !== undefined) throw this.openError
    const sessionId = `fake-session-${++this.counter}`
    this.opened.push(definition)
    const queue = new AsyncQueue<ManagedAgentsEvent>()
    this.sessions.set(sessionId, { queue, closed: false })
    queue.push({ type: 'started' })
    return { sessionId }
  }

  async sendEvent(sessionId: string, text: string): Promise<void> {
    const session = this.require(sessionId)
    if (session.closed) throw new ManagedAgentsSessionError(`session ${sessionId} is closed`)
    session.queue.push({ type: 'input-received', text })
    session.queue.push({ type: 'output', text: `echo: ${text}` })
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

  async closeSession(sessionId: string): Promise<void> {
    const session = this.require(sessionId)
    if (session.closed) return
    session.closed = true
    session.queue.push({ type: 'stopped' })
    session.queue.end()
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
    this.require(sessionId).queue.push({ type: 'output', text })
  }

  private terminate(sessionId: string, event: ManagedAgentsEvent): void {
    const session = this.require(sessionId)
    if (session.closed) return
    session.closed = true
    session.queue.push(event)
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
