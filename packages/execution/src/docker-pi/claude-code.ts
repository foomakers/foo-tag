import type { RpcStdio } from './docker-lifecycle.js'
import type { PiOutcome } from './pi-rpc-adapter.js'

/** Only the terminal result is user-facing. Earlier messages include tool calls and diagnostics. */
export class ClaudeCodeAdapter {
  private state: 'idle' | 'running' | 'closed' = 'idle'
  private readonly queued: string[] = []

  constructor(private readonly stdio: RpcStdio) {}

  prompt(content: string): void {
    if (this.state === 'closed') throw new Error('Claude Code job has ended')
    if (this.state === 'running') {
      this.queued.push(content)
      return
    }
    this.write(content)
    this.state = 'running'
  }

  private write(content: string): void {
    this.stdio.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }))
  }

  abort(): void {
    this.close()
  }

  close(): void {
    this.state = 'closed'
    this.stdio.close()
  }

  async *events(): AsyncGenerator<PiOutcome, void> {
    for await (const line of this.stdio.lines) {
      if (this.state === 'closed') return
      const record = JSON.parse(line) as Record<string, unknown>
      if (record['type'] !== 'result') continue
      const { subtype, is_error, result } = record
      if (subtype !== 'success' || is_error !== false || typeof result !== 'string') return
      // The CLI can combine pending messages into one result. Keep one turn in flight.
      if (this.queued.length) {
        this.write(this.queued.splice(0).join('\n'))
        continue
      }
      this.state = 'closed'
      yield { type: 'output', text: result }
      yield { type: 'settled', aborted: false }
      return
    }
  }
}
