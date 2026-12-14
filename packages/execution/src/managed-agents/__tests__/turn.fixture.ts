import { AnthropicManagedAgentsSdk } from '../anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider } from '../provider.js'
import type { SandboxEvent } from '../../sandbox-provider.js'

export const text = (value: string) => ({ type: 'text', text: value })
export const message = (...content: unknown[]) => ({ type: 'agent.message', content })
export const idle = (reason: string, fields = {}) => ({
  type: 'session.status_idle',
  stop_reason: { type: reason, ...fields },
  stop_details: null,
})

export const toolCall = {
  id: 'tool-1',
  type: 'agent.custom_tool_use',
  name: 'propose_memory',
  input: { change: 'Use UTC' },
}

export const request = (...ids: string[]) => idle('requires_action', { event_ids: ids })
export const laterCall = { ...toolCall, id: 'tool-2', input: { change: 'Too late' } }
export const afterTurn = [message(text('Next')), laterCall, request(laterCall.id), idle('end_turn')]

async function* stream(events: readonly object[], onFrame: (id: string) => void) {
  for (const [index, event] of events.entries()) {
    const frame = {
      id: 'event-' + index,
      processed_at: '2026-12-11T00:00:00Z',
      ...event,
    }
    onFrame(frame.id)
    yield new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n')
  }
}

export function session(events: readonly object[]) {
  const receipts: unknown[] = []
  const receiptFrames: string[] = []
  let currentFrame = ''
  const wire = new AnthropicManagedAgentsSdk({
    apiKey: 'fixture-key',
    agentId: 'agent_test',
    environmentId: 'env_test',
    fetch: async (_url, init) => {
      if (init?.body) {
        receipts.push(JSON.parse(init.body))
        receiptFrames.push(currentFrame)
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        body: stream(events, id => {
          currentFrame = id
        }),
      }
    },
  })
  const provider = new ManagedAgentsSandboxProvider({
    resolveMount: async () => ({ commit: 'abc', skills: ['recap'] }),
    sdk: {
      openSession: async () => ({ sessionId: 'session-1' }),
      events: id => wire.events(id),
      sendToolResult: (...args) => wire.sendToolResult(...args),
      sendEvent: () => {
        throw new Error('unexpected input')
      },
      closeSession: () => {
        throw new Error('unexpected close')
      },
    },
  })
  return { provider, receipts, receiptFrames }
}

export async function replay(events: readonly object[]) {
  const { provider, receipts, receiptFrames } = session(events)
  const proposals: unknown[] = []
  const job = await provider.startJob({
    channelId: 'C1',
    repo: 'org/repo',
    prompt: 'Recap',
    proposeMemory: async input => {
      proposals.push(input)
      return 'posted'
    },
  })
  const seen: SandboxEvent[] = []
  for await (const event of provider.events(job.jobId)) seen.push(event)
  return { result: await provider.result(job.jobId), seen, proposals, receipts, receiptFrames }
}
