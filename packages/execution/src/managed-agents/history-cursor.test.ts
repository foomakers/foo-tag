import { describe, expect, it } from 'vitest'
import { AnthropicManagedAgentsSdk, type FetchLike } from './anthropic-managed-agents.js'

const response = (value: unknown) => ({
  ok: true,
  status: 200,
  json: async () => value,
  body: (async function* () {})(),
})

describe('session history pagination', () => {
  it('ends on a last page that omits next_page, as the real API does', async () => {
    const fetch: FetchLike = async () => response({ data: [] })
    const sdk = new AnthropicManagedAgentsSdk({
      apiKey: 'key',
      agentId: 'agent',
      environmentId: 'environment',
      fetch,
    })

    await expect(
      sdk.startTurn('session', 'hello', new AbortController().signal),
    ).resolves.toBeDefined()
  })
})

describe('readHistory', () => {
  const sdkWith = (pages: Record<string, unknown>) => {
    const urls: string[] = []
    const fetch: FetchLike = async url => {
      urls.push(url)
      const page = new URL(url).searchParams.get('page') ?? ''
      return response(pages[page])
    }
    const sdk = new AnthropicManagedAgentsSdk({
      apiKey: 'key',
      agentId: 'agent',
      environmentId: 'environment',
      fetch,
    })
    return { sdk, urls }
  }

  it('reads every page in order and keeps one entry per event id', async () => {
    const { sdk, urls } = sdkWith({
      '': {
        data: [
          { id: 'e1', type: 'session.status_running' },
          { id: 'e2', type: 'span.model_request_start' },
        ],
        next_page: 'p2',
      },
      p2: {
        data: [
          {
            id: 'e3',
            type: 'agent.message',
            content: [{ type: 'text', text: 'hi' }],
          },
          { id: 'e4', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ],
      },
    })
    expect(await sdk.readHistory('s')).toEqual([
      { id: 'e1', event: { type: 'started' } },
      { id: 'e2', event: null },
      { id: 'e3', event: { type: 'output', text: 'hi' } },
      { id: 'e4', event: { type: 'completed' } },
    ])
    expect(urls).toHaveLength(2)
  })

  it('splits an idle that requests several tool results into stable entries', async () => {
    const call = (id: string) => ({ id, type: 'agent.custom_tool_use', name: 'propose_memory' })
    const { sdk } = sdkWith({
      '': {
        data: [
          call('t1'),
          call('t2'),
          {
            id: 'e9',
            type: 'session.status_idle',
            stop_reason: { type: 'requires_action', event_ids: ['t1', 't2'] },
          },
        ],
      },
    })
    const entries = await sdk.readHistory('s')
    expect(entries.map(e => [e.id, e.event?.type])).toEqual([
      ['t1', undefined],
      ['t2', undefined],
      ['e9', 'memory-proposal'],
      ['e9#1', 'memory-proposal'],
    ])
  })

  it('rejects an entry without an id and a repeated cursor', async () => {
    await expect(sdkWith({ '': { data: [{ type: 'x' }] } }).sdk.readHistory('s')).rejects.toThrow(
      'invalid session history entry',
    )
    await expect(
      sdkWith({
        '': { data: [], next_page: 'p' },
        p: { data: [], next_page: 'p' },
      }).sdk.readHistory('s'),
    ).rejects.toThrow('invalid session history cursor')
  })
})
