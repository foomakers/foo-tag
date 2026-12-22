import { describe, it, expect } from 'vitest'
import {
  AnthropicManagedAgentsSdk,
  toManagedAgentsEvent,
  parseSseData,
  type FetchInit,
  type FetchLike,
  type FetchResponse,
} from './anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider } from './provider.js'
import { ManagedAgentsSessionError, type ManagedAgentsEvent } from './sdk.js'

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

const endpoint = 'https://ma.test'
const ids = { agentId: 'agent_sample', environmentId: 'env_sample' }
const definition = {
  agent: { prompt: 'Run the repository skill.', skills: [] },
  environment: { repo: 'org/project', commit: 'a'.repeat(40) },
}
const sessionId = 'returned/id?#'
const sessionPath = '/v1/sessions/returned%2Fid%3F%23'
const textBlock = (text: string) => ({ type: 'text', text })

function transport(responder: (call: Call) => FetchResponse) {
  const { calls, fetch } = recordingFetch(responder)
  const sdk = new AnthropicManagedAgentsSdk({ ...ids, apiKey: 'key-123', baseUrl: endpoint, fetch })
  return { calls, sdk }
}

function wire(call: Call | undefined, method: string, path: string) {
  if (!call?.init) throw new Error('Missing request')
  expect(call.url).toBe(endpoint + path)
  expect(call.init.method).toBe(method)
  const headers = new Headers(call.init.headers)
  expect(headers.get('anthropic-beta')?.split(',')).toContain('managed-agents-2026-04-01')
  expect(['2023-06-01', '2026-10-21']).toContain(headers.get('anthropic-version'))
  if (call.init.body !== undefined)
    expect(headers.get('content-type')?.split(';')[0]).toBe('application/json')
  if (headers.has('x-api-key')) expect(headers.get('x-api-key')).toBe('key-123')
  else expect(headers.get('authorization')).toBe('Bearer key-123')
}

async function collect(events: AsyncIterable<ManagedAgentsEvent>) {
  const seen: ManagedAgentsEvent[] = []
  for await (const event of events) seen.push(event)
  return seen
}

function isPrompt(call: Call): boolean {
  return JSON.parse(call.init?.body ?? '{}').events?.[0]?.type === 'user.message'
}

function toolFreeSystem(agent: string | Record<string, unknown>) {
  if (typeof agent === 'string') {
    expect(agent).toBe(ids.agentId)
    return
  }
  const { type, id, version, ...overrides } = agent
  expect(id).toBe(ids.agentId)
  if (version !== undefined) expect(Number.isInteger(version) && Number(version) >= 1).toBe(true)
  if (type === 'agent') {
    expect(overrides).toEqual({})
    return
  }
  expect(type).toBe('agent_with_overrides')
  const { tools = [], skills = [], system } = overrides
  expect(overrides).not.toHaveProperty('prompt')
  expect(tools).toEqual([])
  expect(skills).toEqual([])
  if (system != null) expect(typeof system).toBe('string')
  return system
}

function fields(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf('object')
  expect(value).not.toBeNull()
  expect(Array.isArray(value)).toBe(false)
  return value as Record<string, unknown>
}

function checkSource(source: unknown, blockType: unknown) {
  const value = fields(source)
  switch (value.type) {
    case 'url':
      expect(value).toEqual({ type: 'url', url: expect.any(String) })
      break
    case 'file':
      expect(value).toEqual({ type: 'file', file_id: expect.any(String) })
      break
    case 'base64':
      expect(value).toEqual({
        type: 'base64',
        media_type: expect.any(String),
        data: expect.any(String),
      })
      break
    case 'text':
      expect(blockType).toBe('document')
      expect(value).toEqual({ type: 'text', media_type: 'text/plain', data: expect.any(String) })
      break
    default:
      throw new Error('Invalid content source')
  }
}

function messageText(content: unknown): string[] {
  expect(Array.isArray(content)).toBe(true)
  return (content as unknown[]).map(raw => {
    const block = fields(raw)
    switch (block.type) {
      case 'text':
        expect(block).toEqual({ type: 'text', text: expect.any(String) })
        return block.text as string
      case 'redacted':
        expect(block).toEqual({ type: 'redacted' })
        break
      case 'document':
        expect(
          Object.keys(block).every(key => ['type', 'source', 'title', 'context'].includes(key)),
        ).toBe(true)
        if (block.title != null) expect(block.title).toBeTypeOf('string')
        if (block.context != null) expect(block.context).toBeTypeOf('string')
        checkSource(block.source, block.type)
        break
      case 'image':
        expect(Object.keys(block).sort()).toEqual(['source', 'type'])
        checkSource(block.source, block.type)
        break
      default:
        throw new Error('Invalid message block')
    }
    return ''
  })
}

function outcomeText(event: Record<string, unknown>): string {
  expect(
    Object.keys(event).every(key =>
      ['type', 'description', 'rubric', 'max_iterations'].includes(key),
    ),
  ).toBe(true)
  expect(event.description).toBeTypeOf('string')
  const rubric = fields(event.rubric)
  if (rubric.type === 'text') {
    expect(rubric).toEqual({ type: 'text', content: expect.any(String) })
    expect(Array.from(rubric.content as string).length).toBeLessThanOrEqual(262144)
  } else {
    expect(rubric).toEqual({ type: 'file', file_id: expect.any(String) })
  }
  if (event.max_iterations != null) {
    expect(Number.isInteger(event.max_iterations)).toBe(true)
    expect(event.max_iterations).toBeLessThanOrEqual(20)
  }
  return event.description as string
}

function initialText(initial: unknown): string[] {
  expect(Array.isArray(initial)).toBe(true)
  expect((initial as unknown[]).length).toBeLessThanOrEqual(50)
  return (initial as unknown[]).flatMap(raw => {
    const event = fields(raw)
    if (event.type === 'user.define_outcome') return [outcomeText(event)]
    expect(Object.keys(event).sort()).toEqual(['content', 'type'])
    expect(event.type).toBe('user.message')
    return messageText(event.content)
  })
}

function checkInstruction(agent: string | Record<string, unknown>, initialEvents: unknown = []) {
  const system = toolFreeSystem(agent)
  const instructions = initialText(initialEvents)
  if (typeof system === 'string') instructions.push(system)
  expect(instructions.some(text => text.includes(definition.agent.prompt))).toBe(true)
}

function checkRepository(resources: unknown[]) {
  expect(resources).toEqual([
    expect.objectContaining({
      type: 'github_repository',
      url: expect.stringMatching(/^https:\/\/github\.com\/org\/project(?:\.git)?$/),
      checkout: { type: 'commit', sha: definition.environment.commit },
    }),
  ])
  expect(resources[0]).not.toHaveProperty('authorization_token')
}

function initialEventExamples(instruction: string) {
  const outcome = {
    type: 'user.define_outcome',
    description: instruction,
    rubric: { type: 'text', content: 'Check the summary' },
  }
  const messageWith = (...content: unknown[]) => ({ type: 'user.message', content })
  const note = { type: 'text', text: instruction }
  const file = { type: 'file', file_id: 'file_fixture' }
  const url = { type: 'url', url: 'https://fixture.test/input' }
  const encoded = { type: 'base64', media_type: 'image/png', data: 'aGk=' }
  const valid = [
    [outcome],
    [{ ...outcome, rubric: { type: 'text', content: 'x'.repeat(262144) } }],
    [{ ...outcome, rubric: file, max_iterations: null }],
    [{ ...outcome, max_iterations: 20 }],
    Array.from({ length: 50 }, () => messageWith(note)),
    [
      messageWith(
        note,
        { type: 'redacted' },
        { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'fixture' } },
      ),
    ],
    ...['image', 'document'].flatMap(type =>
      [
        file,
        url,
        { ...encoded, media_type: type === 'image' ? 'image/png' : 'application/pdf' },
      ].map(source => [messageWith(note, { type, source })]),
    ),
  ]
  const invalid = [
    [outcome, messageWith(note, { type: 'image' })],
    [{ ...outcome, rubric: { type: 'text', content: 'x'.repeat(262145) } }],
    [messageWith({ type: 'image' })],
    [messageWith({ type: 'document' })],
    [
      messageWith({
        type: 'image',
        source: { type: 'text', media_type: 'text/plain', data: 'hi' },
      }),
    ],
    [messageWith({ type: 'document', source: { type: 'file' } })],
    [messageWith({ type: 'image', source: { type: 'url', url: 7 } })],
    [messageWith({ type: 'document', source: { ...encoded, data: false } })],
    [messageWith({ type: 'text', text: 7 })],
    [messageWith({ type: 'unknown' })],
    [{ ...outcome, rubric: {} }],
    [{ ...outcome, rubric: { type: 'text' } }],
    [{ ...outcome, rubric: { type: 'file', file_id: 7 } }],
    [{ ...outcome, description: 7 }],
    [{ ...outcome, max_iterations: 21 }],
    [{ ...outcome, max_iterations: 1.5 }],
    Array.from({ length: 51 }, () => messageWith(note)),
  ]
  return { valid, invalid }
}

describe('AnthropicManagedAgentsSdk — pinned beta boundary (ADR-004)', () => {
  it('initial-events-execution checks message sources, outcome instructions and SDK limits', () => {
    const { valid, invalid } = initialEventExamples(definition.agent.prompt)
    for (const events of valid) checkInstruction(ids.agentId, events)
    const agent = { type: 'agent_with_overrides', id: ids.agentId, system: definition.agent.prompt }
    for (const events of invalid) expect(() => checkInstruction(agent, events)).toThrow()
  })

  it('http-open posts to sessions and returns the issued identifier', async () => {
    const { sdk, calls } = transport(() => jsonResponse({ id: sessionId }))
    expect(await sdk.openSession(definition)).toEqual({ sessionId })
    expect(calls).toHaveLength(1)
    wire(calls[0], 'POST', '/v1/sessions')
  })

  it('wire-headers accepts the JSON result request and rejects the same request without Content-Type', async () => {
    const { sdk, calls } = transport(() => jsonResponse({}))
    await sdk.sendToolResult(sessionId, 'call', 'posted')
    const call = calls[0]!
    wire(call, 'POST', sessionPath + '/events')
    const headers = new Headers(call.init?.headers)
    headers.delete('content-type')
    expect(() =>
      wire(
        { ...call, init: { ...call.init, headers: Object.fromEntries(headers) } },
        'POST',
        sessionPath + '/events',
      ),
    ).toThrow()
  })

  it('http-open honors an explicitly configured protocol version', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({ id: sessionId }))
    const sdk = new AnthropicManagedAgentsSdk({
      ...ids,
      apiKey: 'key-123',
      fetch,
      anthropicVersion: '2025-01-01',
    })
    await sdk.openSession(definition)
    expect(new Headers(calls[0]?.init?.headers).get('anthropic-version')).toBe('2025-01-01')
  })

  it('http-create-body uses SDK identifiers and the requested commit without credentials', async () => {
    const { sdk, calls } = transport(call =>
      call.init?.method === 'GET'
        ? { ...jsonResponse({ data: [], next_page: null }), body: encodeChunks([]) }
        : jsonResponse({ id: sessionId }),
    )
    const session = await sdk.openSession(definition)
    // The instruction is delivered as the first turn event, after the stream subscription.
    await sdk.startTurn(session.sessionId, definition.agent.prompt)
    const raw = calls[0]?.init?.body ?? '{}'
    expect(raw).not.toContain('key-123')
    const body = JSON.parse(raw)
    expect(body).not.toHaveProperty('environment')
    expect(body.environment_id).toBe(ids.environmentId)
    checkInstruction(body.agent, JSON.parse(calls.at(-1)?.init?.body ?? '{}').events)
    checkRepository(body.resources)
  })

  it('credential-exclusion rejects a distinct repository token on an otherwise valid resource', () => {
    const resource = {
      type: 'github_repository',
      url: 'https://github.com/org/project',
      checkout: { type: 'commit', sha: definition.environment.commit },
    }
    checkRepository([resource])
    expect(() =>
      checkRepository([{ ...resource, authorization_token: 'fixture-only-token' }]),
    ).toThrow()
  })

  it('create-schema checks the instruction separately from metadata and agent identity', () => {
    const reference = { type: 'agent', id: ids.agentId }
    const system = definition.agent.prompt
    const start = [{ type: 'user.message', content: [textBlock(system)] }]
    checkInstruction(reference, start)
    checkInstruction(ids.agentId, start)
    checkInstruction({ ...reference, type: 'agent_with_overrides', system })
    const overrides = { ...reference, type: 'agent_with_overrides', version: 1 }
    checkInstruction({ ...overrides, system, tools: [], skills: [] }, [])
    checkInstruction({ ...overrides, system: null }, start)
    for (const invalid of [{ tools: null }, { skills: {} }, { system: 7 }, { version: '1' }]) {
      expect(() => checkInstruction({ ...overrides, ...invalid }, start)).toThrow()
    }
    expect(() => checkInstruction({ ...overrides, system }, {})).toThrow()
    const metadataOnly = { agent: reference, metadata: { note: system }, initial_events: [] }
    expect(() => checkInstruction(metadataOnly.agent, metadataOnly.initial_events)).toThrow()
    expect(() => checkInstruction({ ...reference, system }, start)).toThrow()
  })

  it.each([undefined, null, 73])('http-no-id rejects an unusable response ID %s', async id => {
    const { sdk } = transport(() => jsonResponse({ id }))
    await expect(sdk.openSession(definition)).rejects.toThrow(/session id/i)
  })

  it.each(['', '.', '..'])(
    'http-empty-id rejects unusable response ID "%s" before follow-up',
    async id => {
      const { sdk, calls } = transport(() => jsonResponse({ id }))
      await expect(sdk.openSession(definition)).rejects.toThrow()
      expect(calls).toHaveLength(1)
    },
  )

  it.each([401, 429])(
    'http-status http-errors propagates HTTP %i on every operation',
    async status => {
      const { sdk } = transport(() => ({ ...jsonResponse({}), ok: false, status }))
      for (const request of [
        () => sdk.openSession(definition),
        () => sdk.sendEvent(sessionId, 'hello'),
        () => collect(sdk.events(sessionId)),
        () => sdk.sendToolResult(sessionId, 'call', 'posted'),
        () => sdk.closeSession(sessionId),
      ]) {
        const result = request()
        await expect(result).rejects.toBeInstanceOf(ManagedAgentsSessionError)
        await expect(result).rejects.toThrow(new RegExp('\\b' + status + '\\b'))
      }
    },
  )

  it('http-input sends a user.message with the unmodified text', async () => {
    const { sdk, calls } = transport(() => jsonResponse({}))
    const text = 'first line\n"second" ☕'
    await sdk.sendEvent(sessionId, text)
    expect(calls).toHaveLength(1)
    wire(calls[0], 'POST', sessionPath + '/events')
    expect(JSON.parse(calls[0]?.init?.body ?? '{}')).toEqual({
      events: [{ type: 'user.message', content: [textBlock(text)] }],
    })
  })

  it('http-stream reads SSE from the stream endpoint without a request body', async () => {
    const { sdk, calls } = transport(() =>
      streamResponse([
        'data: {"type":"agent.message","content":[{"type":"text","text":"hi"}]}\n\n',
        'data: {"type":"session.status_idle","stop_reason":{"type":"end_turn"}}\n\n',
      ]),
    )
    expect(await collect(sdk.events(sessionId))).toEqual([
      { type: 'output', text: 'hi' },
      { type: 'completed' },
    ])
    expect(calls).toHaveLength(1)
    wire(calls[0], 'GET', sessionPath + '/events/stream')
    expect(calls[0]?.init?.body).toBeUndefined()
  })

  it.each([false, true])(
    'http-receipt binds tool results to the call and session (error=%s)',
    async isError => {
      const { sdk, calls } = transport(() => jsonResponse({}))
      const text = isError ? 'Channel publication failed.' : 'posted'
      await sdk.sendToolResult(sessionId, 'call/7', text, isError)
      expect(calls).toHaveLength(1)
      wire(calls[0], 'POST', sessionPath + '/events')
      const result = JSON.parse(calls[0]?.init?.body ?? '{}').events
      const event = {
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'call/7',
        content: [textBlock(text)],
      }
      if (!isError && result?.[0]?.is_error === undefined) expect(result).toEqual([event])
      else expect(result).toEqual([{ ...event, is_error: isError }])
    },
  )

  it.each(['provider', 'session'] as const)(
    'http-stop ends the job after a processed %s interrupt',
    async origin => {
      const release = Promise.withResolvers<void>()
      let interrupted = origin === 'session'
      const { sdk } = transport(call => {
        if (call.init?.method === 'GET' && call.url.includes('session.error'))
          return jsonResponse({ data: [], next_page: null })
        if (call.init?.method === 'GET')
          return {
            ...jsonResponse({}),
            body: (async function* () {
              await release.promise
              const frame = interrupted
                ? {
                    type: 'user.interrupt',
                    id: 'interrupt-1',
                    processed_at: '2026-12-11T00:00:00Z',
                  }
                : { type: 'agent.message', content: [textBlock('still running')] }
              const frames = [
                frame,
                { type: 'agent.message', content: [textBlock('late output after interrupt')] },
                {
                  type: 'session.status_idle',
                  stop_reason: { type: 'end_turn' },
                  stop_details: null,
                },
              ]
              yield* encodeChunks([
                frames.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
              ])
            })(),
          }
        if (call.url === endpoint + sessionPath + '/events' && !isPrompt(call)) {
          wire(call, 'POST', sessionPath + '/events')
          expect(JSON.parse(call.init?.body ?? '{}')).toEqual({
            events: [{ type: 'user.interrupt' }],
          })
          interrupted = true
        }
        return jsonResponse({ id: sessionId })
      })
      const provider = new ManagedAgentsSandboxProvider({
        sdk,
        resolveMount: async () => ({
          commit: definition.environment.commit,
          skills: [],
        }),
      })
      const { jobId } = await provider.startJob({
        channelId: 'C1',
        repo: definition.environment.repo,
        prompt: definition.agent.prompt,
      })
      try {
        if (origin === 'provider') await provider.stop(jobId)
      } finally {
        release.resolve()
      }
      const seen = []
      for await (const event of provider.events(jobId)) seen.push(event)
      expect.soft(interrupted).toBe(true)
      expect.soft(seen).toEqual([{ type: 'stopped', jobId }])
      expect(await provider.result(jobId)).toEqual({ jobId, status: 'stopped', output: '' })
    },
  )

  it('http-drop exposes EOF and propagates a broken stream after its last valid frame', async () => {
    const empty = transport(() => jsonResponse({}))
    expect(await collect(empty.sdk.events(sessionId))).toEqual([])
    const { sdk } = transport(() => ({
      ...jsonResponse({}),
      body: (async function* () {
        yield* encodeChunks([
          'data: {"type":"agent.message","content":[{"type":"text","text":"before"}]}\n\n',
        ])
        throw new Error('stream interrupted')
      })(),
    }))
    const stream = sdk.events(sessionId)[Symbol.asyncIterator]()
    expect(await stream.next()).toMatchObject({
      done: false,
      value: { type: 'output', text: 'before' },
    })
    await expect(stream.next()).rejects.toThrow('stream interrupted')
  })
})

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
    deferPrompt: true,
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
    const raw = [
      call('1'),
      call('2'),
      idle,
      idle,
      { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
    ]
    const { fetch } = recordingFetch(() =>
      streamResponse(raw.map(event => 'data: ' + JSON.stringify(event) + '\n')),
    )
    const sdk = new AnthropicManagedAgentsSdk({ ...ids, apiKey: 'test', fetch })
    const events = []
    for await (const event of sdk.events('s')) events.push(event)
    expect(events).toEqual([
      { type: 'memory-proposal', id: '2', input: { change: '2' } },
      { type: 'completed' },
    ])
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
