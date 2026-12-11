import { describe, it, expect } from 'vitest'
import {
  AnthropicManagedAgentsSdk,
  toManagedAgentsEvent,
  parseSseData,
  type FetchInit,
  type FetchLike,
  type FetchResponse,
} from './anthropic-managed-agents.js'
import type { ManagedAgentsEvent } from './sdk.js'

interface Call {
  url: string
  init: FetchInit | undefined
}

function jsonResponse(value: unknown): FetchResponse {
  return { ok: true, status: 200, json: async () => value, body: null }
}

async function* encodeChunks(chunks: string[]): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder()
  for (const chunk of chunks) yield encoder.encode(chunk)
}

function streamResponse(chunks: string[]): FetchResponse {
  return { ok: true, status: 200, json: async () => ({}), body: encodeChunks(chunks) }
}

function recordingFetch(responder: (call: Call) => FetchResponse): {
  fetch: FetchLike
  calls: Call[]
} {
  const calls: Call[] = []
  const fetch: FetchLike = (url, init) => {
    const call = { url, init }
    calls.push(call)
    return Promise.resolve(responder(call))
  }
  return { fetch, calls }
}

describe('AnthropicManagedAgentsSdk — pinned beta boundary (ADR-004, DoD)', () => {
  it('pins the anthropic-beta header on the session-open request it emits', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({ id: 'sess-1' }))
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'k', baseUrl: 'https://ma.test', fetch })

    await sdk.openSession({
      agent: { prompt: 'go', skills: ['s'] },
      environment: { repo: 'o/r', commit: 'abc' },
    })

    expect(calls[0]?.url).toBe('https://ma.test/v1/agent_sessions')
    expect(calls[0]?.init?.headers?.['anthropic-beta']).toBe('managed-agents-2026-04-01')
    expect(calls[0]?.init?.headers?.['x-api-key']).toBe('k')
  })

  it('places no credential in the session-open body', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({ id: 'sess-1' }))
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'secret', fetch })
    await sdk.openSession({
      agent: { prompt: 'go', skills: [] },
      environment: { repo: 'o/r', commit: 'abc' },
    })
    expect(calls[0]?.init?.body).not.toContain('secret')
    expect(JSON.parse(calls[0]?.init?.body ?? '{}')).toEqual({
      agent: { prompt: 'go', skills: [] },
      environment: { repo: 'o/r', commit: 'abc' },
    })
  })

  it('returns the session id the API reports', async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ id: 'sess-42' }))
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'k', fetch })
    const session = await sdk.openSession({
      agent: { prompt: 'go', skills: [] },
      environment: { repo: 'o/r', commit: 'abc' },
    })
    expect(session.sessionId).toBe('sess-42')
  })

  it('fails closed when the API returns an error status', async () => {
    const { fetch } = recordingFetch(() => ({
      ok: false,
      status: 500,
      json: async () => ({}),
      body: null,
    }))
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'k', fetch })
    await expect(
      sdk.openSession({
        agent: { prompt: 'go', skills: [] },
        environment: { repo: 'o/r', commit: 'c' },
      }),
    ).rejects.toThrow(/request failed/)
  })

  it('posts a thread message to the input endpoint with the beta pinned', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({}))
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'k', baseUrl: 'https://ma.test', fetch })
    await sdk.sendEvent('sess-1', 'hello')
    expect(calls[0]?.url).toBe('https://ma.test/v1/agent_sessions/sess-1/input')
    expect(calls[0]?.init?.headers?.['anthropic-beta']).toBe('managed-agents-2026-04-01')
    expect(JSON.parse(calls[0]?.init?.body ?? '{}')).toEqual({ text: 'hello' })
  })

  it('streams events parsed from the SSE response', async () => {
    const { fetch } = recordingFetch(() =>
      streamResponse([
        'data: {"type":"session.started"}\n',
        'data: {"type":"session.output","text":"hi"}\n',
        'data: {"type":"session.completed"}\n',
      ]),
    )
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'k', fetch })
    const events: ManagedAgentsEvent[] = []
    for await (const event of sdk.events('sess-1')) events.push(event)
    expect(events).toEqual([
      { type: 'started' },
      { type: 'output', text: 'hi' },
      { type: 'completed' },
    ])
  })
})

describe('toManagedAgentsEvent — beta wire mapping', () => {
  it('maps every known beta event type', () => {
    expect(toManagedAgentsEvent({ type: 'session.started' })).toEqual({ type: 'started' })
    expect(toManagedAgentsEvent({ type: 'session.input', text: 'x' })).toEqual({
      type: 'input-received',
      text: 'x',
    })
    expect(toManagedAgentsEvent({ type: 'session.output', text: 'y' })).toEqual({
      type: 'output',
      text: 'y',
    })
    expect(toManagedAgentsEvent({ type: 'session.stopped' })).toEqual({ type: 'stopped' })
    expect(toManagedAgentsEvent({ type: 'session.completed' })).toEqual({ type: 'completed' })
    expect(toManagedAgentsEvent({ type: 'session.error', message: 'boom' })).toEqual({
      type: 'failed',
      reason: 'boom',
    })
  })

  it.each(['ask', 'deny', 'unrecognized', null])(
    'does not execute a call with permission %s',
    permission => {
      expect(
        toManagedAgentsEvent({
          type: 'agent.custom_tool_use',
          id: '1',
          name: 'propose_memory',
          input: {},
          evaluated_permission: permission,
        }),
      ).toBeNull()
    },
  )

  it('releases only an outstanding permission-less call explicitly required by the session', async () => {
    const call = (id: string) => ({
      type: 'agent.custom_tool_use',
      id,
      name: 'propose_memory',
      input: { change: id },
    })
    const idle = {
      type: 'session.status_idle',
      stop_reason: { type: 'requires_action', event_ids: ['2', 'unknown'] },
    }
    const raw = [call('1'), call('2'), idle, idle, { type: 'session.completed' }]
    const { fetch } = recordingFetch(() =>
      streamResponse(raw.map(event => 'data: ' + JSON.stringify(event) + '\n')),
    )
    const sdk = new AnthropicManagedAgentsSdk({ apiKey: 'test', fetch })
    const events = []
    for await (const event of sdk.events('s')) events.push(event)
    expect(events).toEqual([
      { type: 'memory-proposal', id: '2', input: { change: '2' } },
      { type: 'completed' },
    ])
  })

  it('ignores an unknown or malformed event shape', () => {
    expect(toManagedAgentsEvent({ type: 'session.unknown' })).toBeNull()
    expect(toManagedAgentsEvent(null)).toBeNull()
    expect(toManagedAgentsEvent('nope')).toBeNull()
  })
})

describe('parseSseData', () => {
  it('parses data-framed payloads split across chunks', async () => {
    const payloads: unknown[] = []
    for await (const value of parseSseData(
      encodeChunks(['data: {"a":', '1}\n', 'ignored line\n']),
    )) {
      payloads.push(value)
    }
    expect(payloads).toEqual([{ a: 1 }])
  })
})
