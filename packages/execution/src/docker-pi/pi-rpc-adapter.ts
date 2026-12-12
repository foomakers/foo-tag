import type { RpcStdio } from './docker-lifecycle.js'

/** What the pi RPC stream means to the provider (spec RPC-01/RPC-02). */
export type PiOutcome =
  | { readonly type: 'output'; readonly text: string }
  | { readonly type: 'settled'; readonly aborted: boolean }
  | { readonly type: 'failed'; readonly reason: string }

/**
 * Drives `pi --mode rpc` over its stdio and translates the record stream into
 * `PiOutcome`s. Status and output come solely from pi's own stream (ADR-004).
 * Ends after the first `settled` / `failed`, or `failed` if the stream breaks.
 */
export class PiRpcAdapter {
  private running = false

  constructor(private readonly stdio: RpcStdio) {}

  /** Send text as a prompt, or as a follow-up when a turn is still running. */
  prompt(text: string): void {
    this.stdio.write(
      JSON.stringify(
        this.running ? { type: 'follow_up', message: text } : { type: 'prompt', message: text },
      ),
    )
    this.running = true
  }

  abort(): void {
    this.stdio.write(JSON.stringify({ type: 'abort' }))
  }

  close(): void {
    this.stdio.close()
  }

  async *events(): AsyncGenerator<PiOutcome, void> {
    try {
      for await (const line of this.stdio.lines) {
        const outcome = this.translate(parse(line))
        if (outcome !== undefined) yield outcome
        if (outcome?.type === 'settled' || outcome?.type === 'failed') return
      }
      yield { type: 'failed', reason: 'rpc stream ended before the turn settled' }
    } catch (e) {
      yield { type: 'failed', reason: String(e) }
    }
  }

  private translate(record: PiRecord | undefined): PiOutcome | undefined {
    if (record === undefined) return undefined
    if (record.type === 'response' && record.success === false) {
      return { type: 'failed', reason: String(record.error ?? 'command rejected') }
    }
    if (record.type === 'agent_settled') {
      this.running = false
      return { type: 'settled', aborted: record.aborted === true }
    }
    const update = record.assistantMessageEvent
    if (
      record.type === 'message_update' &&
      update?.type === 'text_delta' &&
      typeof update.delta === 'string'
    ) {
      return { type: 'output', text: update.delta }
    }
    return undefined
  }
}

interface PiRecord {
  type?: unknown
  success?: unknown
  error?: unknown
  aborted?: unknown
  assistantMessageEvent?: { type?: unknown; delta?: unknown }
}

function parse(line: string): PiRecord | undefined {
  try {
    const v: unknown = JSON.parse(line)
    return typeof v === 'object' && v !== null ? (v as PiRecord) : undefined
  } catch {
    return undefined
  }
}
