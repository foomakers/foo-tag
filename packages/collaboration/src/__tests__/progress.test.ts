import { describe, it, expect } from 'vitest'
import { CoalescedProgress, type ProgressSink, type ProgressTarget } from '../progress.js'

interface Edit {
  readonly kind: 'open' | 'update'
  readonly text: string
}

/** Records every open/update so a test can assert ONE message, coalesced. */
class RecordingSink implements ProgressSink {
  readonly edits: Edit[] = []
  private counter = 0

  async open(_target: ProgressTarget, text: string): Promise<string> {
    this.edits.push({ kind: 'open', text })
    return `ts-${++this.counter}`
  }

  async update(_target: ProgressTarget, _messageTs: string, text: string): Promise<void> {
    this.edits.push({ kind: 'update', text })
  }
}

const target: ProgressTarget = { channelId: 'C1', threadTs: '1700.0001' }

describe('CoalescedProgress', () => {
  it('opens the message once and edits it in place for later chunks (AC-3)', async () => {
    const sink = new RecordingSink()
    const progress = new CoalescedProgress(sink, target)

    await progress.append('Hel')
    await progress.append('lo')
    await progress.append(' world')

    expect(sink.edits.map(e => e.kind)).toEqual(['open', 'update', 'update'])
    expect(sink.edits.at(-1)?.text).toBe('Hello world')
    expect(sink.edits.filter(e => e.kind === 'open')).toHaveLength(1)
  })

  it('appends a notice after the streamed output in the same message', async () => {
    const sink = new RecordingSink()
    const progress = new CoalescedProgress(sink, target)

    await progress.append('partial')
    await progress.note('[interrupted]')

    expect(sink.edits.at(-1)?.kind).toBe('update')
    expect(sink.edits.at(-1)?.text).toBe('partial\n\n[interrupted]')
  })

  it('opens the message with a standalone notice when there is no output yet', async () => {
    const sink = new RecordingSink()
    const progress = new CoalescedProgress(sink, target)

    await progress.note('could not start')

    expect(sink.edits).toEqual([{ kind: 'open', text: 'could not start' }])
  })
})
