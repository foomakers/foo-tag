import Anthropic from '@anthropic-ai/sdk'

// Only prompt fields accepted by count_tokens. Never take token counts from pi.
const promptFields = new Set([
  'model',
  'messages',
  'system',
  'tools',
  'tool_choice',
  'thinking',
  'cache_control',
  'compaction',
  'context_management',
  'output_config',
  'output_format',
  'speed',
])

/** count_tokens is an estimate. Only a fixed model's input window bounds a paid prompt. */
export async function anthropicInputBound(
  client: Anthropic,
  model: string,
  estimate: number,
  signal?: AbortSignal,
): Promise<number | null> {
  if (!Number.isSafeInteger(estimate) || estimate < 0) return null
  try {
    const info = await client.models.retrieve(model, {}, { signal })
    const limit = info.max_input_tokens
    if (info.id !== model || limit === null || !Number.isSafeInteger(limit)) return null
    return limit > 0 && limit >= estimate ? limit : null
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

export function anthropicForwarder(apiKey: string, transport?: typeof fetch) {
  if (!apiKey.trim()) throw new Error('model proxy requires a service API key')
  const client = new Anthropic({
    apiKey,
    authToken: null,
    baseURL: 'https://api.anthropic.com',
    maxRetries: 0,
    fetchOptions: { redirect: 'error' },
    logLevel: 'off',
    ...(transport && { fetch: transport }),
  })
  const forward = (body: object, beta: string | undefined, signal: AbortSignal) =>
    client
      .post('/v1/messages?beta=true', {
        body,
        signal,
        headers: beta === undefined ? {} : { 'anthropic-beta': beta },
      })
      .asResponse()
  forward.countTokens = async (body: object, beta: string | undefined, signal: AbortSignal) => {
    const prompt = Object.entries(body).filter(([key]) => promptFields.has(key))
    const result = await client.post<{ input_tokens: number }>('/v1/messages/count_tokens', {
      body: Object.fromEntries(prompt),
      signal,
      headers: beta === undefined ? {} : { 'anthropic-beta': beta },
    })
    return result.input_tokens
  }
  forward.inputBound = (model: string, estimate: number, signal: AbortSignal) =>
    anthropicInputBound(client, model, estimate, signal)
  return forward
}

type Usage = Partial<Anthropic.Usage>

function readEvent(line: string, usage: Usage) {
  if (!line.startsWith('data:')) return
  let event: Anthropic.RawMessageStreamEvent
  try {
    event = JSON.parse(line.slice(5))
  } catch {
    return
  }
  const type = event?.type
  if (type === 'message_start') Object.assign(usage, event.message.usage)
  // Delta counters are cumulative. Null input fields leave the starting counts intact.
  if (type === 'message_delta') {
    for (const key of [
      'input_tokens',
      'cache_creation_input_tokens',
      'cache_read_input_tokens',
      'output_tokens',
    ] as const) {
      if (event.usage[key] != null) usage[key] = event.usage[key]
    }
    // The final counts can arrive even if the stream breaks before message_stop.
    return event.delta?.stop_reason != null
  }
  return type === 'message_stop'
}

export function trackUsage(
  response: Response,
  record: (usage: { inputTokens: number; outputTokens: number }) => unknown,
  settled: () => void = () => {},
): Response {
  const type = response.headers.get('content-type')
  const streaming = type?.startsWith('text/event-stream')
  if (!response.ok || !response.body || (!streaming && !type?.startsWith('application/json'))) {
    settled()
    return response
  }
  const decoder = new TextDecoder()
  const usage: Usage = {}
  let recorded = false
  const recordOnce = async () => {
    if (recorded || usage.input_tokens == null || usage.output_tokens == null) return
    const inputTokens =
      usage.input_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0)
    await record({ inputTokens, outputTokens: usage.output_tokens })
    recorded = true
    settled()
  }
  let pending = ''
  const relay = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      if (streaming) {
        const lines = pending.split('\n')
        pending = lines.pop()!
        // A disconnect after a terminal event can skip flush entirely.
        for (const line of lines) if (readEvent(line, usage)) await recordOnce()
      }
      controller.enqueue(chunk)
    },
    async flush() {
      pending += decoder.decode()
      if (streaming) readEvent(pending, usage)
      else Object.assign(usage, JSON.parse(pending).usage)
      await recordOnce()
    },
  })
  // Cancellation and upstream errors bypass flush. Neither may strand the next request.
  const finish = () => {
    if (!recorded) settled()
  }
  void response.body.pipeTo(relay.writable).then(finish, finish)
  return new Response(relay.readable, response)
}
