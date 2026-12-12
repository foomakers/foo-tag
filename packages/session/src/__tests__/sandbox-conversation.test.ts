import { describe, it, expect } from 'vitest'
import { createLogger } from '@learnn/shared'
import { ManagedAgentsSandboxProvider } from '@learnn/execution'
import { FakeManagedAgentsSdk } from '@learnn/execution/test-utils'
import type { ProgressSink, ProgressTarget } from '@learnn/collaboration'
import { openSandboxConversation, type SandboxConversationDeps } from '../sandbox-conversation.js'

const logger = createLogger('silent')
const target: ProgressTarget = { channelId: 'C_LEARNN_TAG', threadTs: '1700.0001' }
const request = { channelId: 'C_LEARNN_TAG', repo: 'learnn-com/learnn-tag', prompt: 'do it' }

interface Edit {
  readonly kind: 'open' | 'update'
  readonly text: string
}

class RecordingSink implements ProgressSink {
  readonly edits: Edit[] = []
  private counter = 0
  async open(_target: ProgressTarget, text: string): Promise<string> {
    this.edits.push({ kind: 'open', text })
    return `ts-${++this.counter}`
  }
  async update(_target: ProgressTarget, _ts: string, text: string): Promise<void> {
    this.edits.push({ kind: 'update', text })
  }
  get last(): string {
    return this.edits.at(-1)?.text ?? ''
  }
}

function setup(): {
  sdk: FakeManagedAgentsSdk
  sink: RecordingSink
  deps: SandboxConversationDeps
} {
  const sdk = new FakeManagedAgentsSdk()
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
  })
  const sink = new RecordingSink()
  return { sdk, sink, deps: { provider, progress: sink, logger } }
}

describe('openSandboxConversation — end-to-end over the managed-agents provider', () => {
  it('sends a thread message to the session and coalesces output into one message (AC-2, AC-3)', async () => {
    const { sdk, sink, deps } = setup()
    const outcome = await openSandboxConversation(deps, request, target)
    if (!outcome.ok) throw new Error('expected an open conversation')

    const send = await outcome.conversation.send('hi')
    expect(send.ok).toBe(true)
    sdk.completeSession(outcome.conversation.jobId)
    await outcome.conversation.done

    expect(sink.edits.filter(e => e.kind === 'open')).toHaveLength(1)
    expect(sink.last).toContain('echo: hi')
    expect(sink.last.toLowerCase()).not.toContain('interrupted')
  })

  it('terminates cleanly on completion, state owned by our service (AC-4)', async () => {
    const { sdk, deps } = setup()
    const outcome = await openSandboxConversation(deps, request, target)
    if (!outcome.ok) throw new Error('expected an open conversation')
    sdk.completeSession(outcome.conversation.jobId)
    await expect(outcome.conversation.done).resolves.toBeUndefined()
  })

  it('surfaces a session-open failure in the thread (edge case: no silent hang)', async () => {
    const { sdk, sink, deps } = setup()
    sdk.openError = new Error('beta down')
    const outcome = await openSandboxConversation(deps, request, target)

    expect(outcome.ok).toBe(false)
    expect(sink.edits).toHaveLength(1)
    expect(sink.last).toMatch(/couldn't start/i)
    expect(sink.last).not.toContain('beta down')
  })

  it('surfaces a stream interruption and does not resume (edge case)', async () => {
    const { sdk, sink, deps } = setup()
    const outcome = await openSandboxConversation(deps, request, target)
    if (!outcome.ok) throw new Error('expected an open conversation')
    await outcome.conversation.send('hi')
    sdk.failSession(outcome.conversation.jobId, 'beta stream error')
    await outcome.conversation.done

    expect(sink.last.toLowerCase()).toContain('interrupted')
  })

  it('gives a not-ready notice when a message arrives after the session ended (edge case)', async () => {
    const { sdk, deps } = setup()
    const outcome = await openSandboxConversation(deps, request, target)
    if (!outcome.ok) throw new Error('expected an open conversation')
    sdk.completeSession(outcome.conversation.jobId)
    await outcome.conversation.done

    const send = await outcome.conversation.send('late')
    expect(send.ok).toBe(false)
    if (!send.ok) expect(send.notice.toLowerCase()).toContain("isn't ready")
  })
})
