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

const legacy = [
  { type: 'session.started' },
  { type: 'session.input', text: 'wrong' },
  { type: 'session.output', text: 'x' },
  { type: 'session.stopped' },
  { type: 'session.completed' },
]
const image = { type: 'image', source: { type: 'url', url: 'https://example.test/image.png' } }
const documentBlock = {
  type: 'document',
  source: { type: 'text', media_type: 'text/plain', data: 'not an echo' },
}
const frames = [
  { type: 'session.status_running' },
  { type: 'user.message', content: [{ type: 'text', text: 'go' }] },
  {
    type: 'user.message',
    content: [
      { type: 'text', text: 'a' },
      image,
      documentBlock,
      { type: 'redacted' },
      { type: 'text', text: 'b' },
    ],
  },
  { type: 'user.message', content: [image] },
  {
    type: 'agent.message',
    content: [{ type: 'text', text: 'h' }, { type: 'redacted' }, { type: 'text', text: 'i' }],
  },
  { type: 'agent.message', content: [{ type: 'redacted' }] },
  { type: 'user.message', content: [documentBlock] },
  { type: 'session.status_idle', stop_reason: { type: 'end_turn' }, stop_details: null },
]
const expected = [
  { type: 'started' },
  { type: 'input-received', text: 'go' },
  { type: 'input-received', text: 'ab' },
  null,
  { type: 'output', text: 'hi' },
  null,
  null,
  { type: 'completed' },
]
const sse = (event: unknown) => 'data: ' + JSON.stringify(event) + '\n\n'

describe('AnthropicManagedAgentsSdk — pinned beta boundary (ADR-004, DoD)', () => {
  const options = {
    apiKey: 'secret',
    agentId: 'agent_01Test',
    environmentId: 'env_01Test',
    baseUrl: 'https://ma.test',
  }
  const definition = {
    agent: { prompt: 'go', skills: [] },
    environment: { repo: 'o/r', commit: 'a'.repeat(40) },
  }

  it('W1 pins the beta and mounts the recorded commit without credentials', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({ id: 'sess-1' }))
    const sdk = new AnthropicManagedAgentsSdk({ ...options, fetch })
    await sdk.openSession(definition)
    expect(calls[0]!.url).toBe('https://ma.test/v1/sessions')
    expect(calls[0]!.init!.method).toBe('POST')
    expect(calls[0]!.init!.headers!['anthropic-beta']).toBe('managed-agents-2026-04-01')
    expect(calls[0]!.init!.headers!['x-api-key']).toBe('secret')
    expect(calls[0]!.init!.body).not.toContain('secret')
    expect(JSON.parse(calls[0]!.init!.body ?? '{}')).toEqual({
      agent: options.agentId,
      environment_id: options.environmentId,
      resources: [
        {
          type: 'github_repository',
          url: 'https://github.com/o/r',
          checkout: { type: 'commit', sha: definition.environment.commit },
        },
      ],
    })
  })

  it('C1 returns the session id the API reports', async () => {
    const { fetch } = recordingFetch(() => jsonResponse({ id: 'sess-42' }))
    const sdk = new AnthropicManagedAgentsSdk({ ...options, fetch })
    const session = await sdk.openSession(definition)
    expect(session.sessionId).toBe('sess-42')
  })

  it('C1 fails closed when the API returns an error status', async () => {
    const { fetch } = recordingFetch(() => ({
      ok: false,
      status: 500,
      json: async () => ({}),
      body: null,
    }))
    const sdk = new AnthropicManagedAgentsSdk({ ...options, fetch })
    await expect(sdk.openSession(definition)).rejects.toThrow(/request failed/)
  })

  it.each([
    ['send', { type: 'user.message', content: [{ type: 'text', text: 'hello' }] }],
    ['stop', { type: 'user.interrupt' }],
  ] as const)('W2 posts %s to session events', async (action, event) => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({ data: [] }))
    const sdk = new AnthropicManagedAgentsSdk({ ...options, fetch })
    if (action === 'send') await sdk.sendEvent('sess-1', 'hello')
    else await sdk.closeSession('sess-1')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://ma.test/v1/sessions/sess-1/events')
    expect(calls[0]!.init!.method).toBe('POST')
    expect(calls[0]!.init!.headers!['anthropic-beta']).toBe('managed-agents-2026-04-01')
    expect(JSON.parse(calls[0]!.init!.body ?? '{}')).toEqual({ events: [event] })
  })

  it('W3 mapping preserves ordered text through the exported mapper', () => {
    expect(frames.map(toManagedAgentsEvent)).toEqual(expected)
  })

  it('W3 streams beta session events and preserves text block order', async () => {
    const { fetch, calls } = recordingFetch(() => streamResponse(frames.map(sse)))
    const sdk = new AnthropicManagedAgentsSdk({ ...options, fetch })
    const events: ManagedAgentsEvent[] = []
    for await (const event of sdk.events('sess-1')) events.push(event)
    expect(events).toEqual(expected.filter(Boolean))
    expect(calls[0]!.url).toBe('https://ma.test/v1/sessions/sess-1/events/stream')
    expect(calls[0]!.init!.method).toBe('GET')
    expect(calls[0]!.init!.headers!['anthropic-beta']).toBe('managed-agents-2026-04-01')
  })

  it('W4 decoder ignores synthetic frames until the real interrupt', async () => {
    const raw = [frames[0], ...legacy, frames[1], frames[4], { type: 'user.interrupt' }]
    const { fetch } = recordingFetch(() => streamResponse(raw.map(sse)))
    const sdk = new AnthropicManagedAgentsSdk({ ...options, fetch })
    const events: ManagedAgentsEvent[] = []
    for await (const event of sdk.events('sess-1')) events.push(event)
    expect(events).toEqual([expected[0], expected[1], expected[4], { type: 'stopped' }])
    expect(toManagedAgentsEvent(raw.at(-1))).toEqual({ type: 'stopped' })
  })
})

describe('toManagedAgentsEvent — beta wire mapping', () => {
  it('W5 a retrying model error is not a terminal failure', () => {
    expect(
      toManagedAgentsEvent({
        type: 'session.error',
        error: {
          type: 'model_overloaded_error',
          retry_status: { type: 'retrying' },
          message: 'busy',
        },
      }),
    ).toBeNull()
  })

  it.each(legacy)('W4 ignores legacy %j', raw => expect(toManagedAgentsEvent(raw)).toBeNull())

  it.each([
    { type: 'agent.message', content: [{ type: 'redacted' }] },
    { type: 'agent.message', content: [{ type: 'text', text: 7 }] },
    { type: 'agent.message', content: 'bad' },
    { type: 'agent.thinking', text: 'private' },
  ])('C2 ignores non-output %j', raw => {
    expect(toManagedAgentsEvent(raw)).toBeNull()
  })

  it('C2 ignores an unknown or malformed event shape', () => {
    expect(toManagedAgentsEvent({ type: 'session.unknown' })).toBeNull()
    expect(toManagedAgentsEvent(null)).toBeNull()
    expect(toManagedAgentsEvent('nope')).toBeNull()
  })
})

describe('parseSseData', () => {
  it('C3 parses data-framed payloads split across chunks', async () => {
    const payloads: unknown[] = []
    for await (const value of parseSseData(
      encodeChunks(['data: {"a":', '1}\n', 'ignored line\n']),
    )) {
      payloads.push(value)
    }
    expect(payloads).toEqual([{ a: 1 }])
  })
})
