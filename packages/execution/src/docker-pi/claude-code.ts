import type { RpcStdio } from './docker-lifecycle.js'
import type { PiOutcome } from './pi-rpc-adapter.js'

/** Only the terminal result is user-facing. Earlier messages include tool calls and diagnostics. */
export class ClaudeCodeAdapter {
  constructor(private readonly stdio: RpcStdio) {}

  prompt(content: string): void {
    this.stdio.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }))
  }

  abort(): void {
    this.close()
  }

  close(): void {
    this.stdio.close()
  }

  async *events(): AsyncGenerator<PiOutcome, void> {
    for await (const line of this.stdio.lines) {
      const record = JSON.parse(line) as Record<string, unknown>
      if (record['type'] !== 'result') continue
      const { subtype, is_error, result } = record
      if (subtype !== 'success' || is_error !== false || typeof result !== 'string') return
      yield { type: 'output', text: result }
      yield { type: 'settled', aborted: false }
      return
    }
  }
}
