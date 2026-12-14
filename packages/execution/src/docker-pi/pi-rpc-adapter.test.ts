import { describe, it, expect } from 'vitest'
import { FakePiRpc } from '../test-utils/index.js'
import { PiRpcAdapter, type PiOutcome } from './pi-rpc-adapter.js'

async function collect(adapter: PiRpcAdapter): Promise<PiOutcome[]> {
  const out: PiOutcome[] = []
  for await (const o of adapter.events()) out.push(o)
  return out
}

describe('PiRpcAdapter', () => {
  it('sends a prompt, then follow_up while a turn runs', () => {
    const pi = new FakePiRpc()
    const adapter = new PiRpcAdapter(pi)
    adapter.prompt('one')
    adapter.prompt('two')
    expect(pi.commands.map(c => c.type)).toEqual(['prompt', 'follow_up'])
  })

  it('maps text deltas to output and end of turn to settled, in order', async () => {
    const pi = new FakePiRpc()
    const adapter = new PiRpcAdapter(pi)
    adapter.prompt('hi')
    pi.settle()
    expect(await collect(adapter)).toEqual([
      { type: 'output', text: 'echo: hi' },
      { type: 'settled', aborted: false },
    ])
  })

  it('closes the stream exactly once at the terminal record', async () => {
    const pi = new FakePiRpc()
    const adapter = new PiRpcAdapter(pi)
    pi.settle()
    pi.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'late' },
    })
    expect(await collect(adapter)).toEqual([{ type: 'settled', aborted: false }])
  })

  it('maps abort to an aborted settle', async () => {
    const pi = new FakePiRpc()
    const adapter = new PiRpcAdapter(pi)
    adapter.abort()
    expect(await collect(adapter)).toEqual([{ type: 'settled', aborted: true }])
  })

  it('surfaces a final model failure after pi settles and permits a successful retry', async () => {
    for (const recovered of [false, true]) {
      const pi = new FakePiRpc()
      const adapter = new PiRpcAdapter(pi)
      pi.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } })
      if (recovered)
        pi.emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
      pi.settle()
      expect((await collect(adapter)).at(-1)?.type).toBe(recovered ? 'settled' : 'failed')
    }
  })

  it('maps a stream break to failed', async () => {
    const pi = new FakePiRpc()
    const adapter = new PiRpcAdapter(pi)
    pi.crash()
    expect(await collect(adapter)).toMatchObject([{ type: 'failed' }])
  })

  it('maps a rejected command to failed and ignores garbage / unrelated records', async () => {
    const pi = new FakePiRpc()
    const adapter = new PiRpcAdapter(pi)
    pi.emit({ type: 'tool_execution_start' })
    pi.emit({ type: 'response', command: 'prompt', success: false, error: 'bad model' })
    expect(await collect(adapter)).toEqual([{ type: 'failed', reason: 'bad model' }])
  })
})
