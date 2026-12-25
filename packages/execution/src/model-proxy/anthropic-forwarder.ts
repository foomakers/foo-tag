import Anthropic from '@anthropic-ai/sdk'
import type { ModelApi, Usage } from './api.js'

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

export function readAnthropicUsage(data: unknown, usage: Usage): boolean {
  const event = data as Anthropic.RawMessageStreamEvent
  const { type } = event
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

function readLine(line: string, usage: Usage, read: ModelApi['readUsage']): boolean {
  if (!line.startsWith('data:')) return false
  try {
    return read(JSON.parse(line.slice(5)), usage)
  } catch {
    return false
  }
}

type Counts = { inputTokens: number; outputTokens: number }
export type RetrySettlement = () => Promise<void>

interface Tracking {
  read?: ModelApi['readUsage']
  /** Charged when the response ends without its counts. */
  unreported?: Counts | undefined
}

/** Passes the body on and hands its final counts to `found` as soon as they are known. */
function usageRelay(
  streaming: boolean,
  read: ModelApi['readUsage'],
  found: (counts: Counts) => Promise<void>,
) {
  const decoder = new TextDecoder()
  const usage: Usage = {}
  const report = async () => {
    if (usage.input_tokens == null || usage.output_tokens == null) return
    const inputTokens =
      usage.input_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0)
    await found({ inputTokens, outputTokens: usage.output_tokens })
  }
  let pending = ''
  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      if (streaming) {
        const lines = pending.split('\n')
        pending = lines.pop()!
        // A disconnect after a terminal event can skip flush entirely.
        for (const line of lines) if (readLine(line, usage, read)) await report()
      }
      controller.enqueue(chunk)
    },
    async flush() {
      pending += decoder.decode()
      if (streaming) readLine(pending, usage, read)
      else Object.assign(usage, JSON.parse(pending).usage)
      await report()
    },
  })
}

export function trackUsage(
  response: Response,
  record: (usage: Counts) => unknown,
  settled: (retry?: RetrySettlement) => void = () => {},
  { read = readAnthropicUsage, unreported }: Tracking = {},
): Response {
  const type = response.headers.get('content-type')
  const streaming = !!type?.startsWith('text/event-stream')
  if (!response.ok || !response.body || (!streaming && !type?.startsWith('application/json'))) {
    settled()
    return response
  }
  const { recordOnce, finish } = usageSettlement(record, settled, unreported)
  const relay = usageRelay(streaming, read, recordOnce)
  void response.body
    .pipeTo(relay.writable)
    .then(finish, finish)
    .catch(() => {})
  return new Response(relay.readable, response)
}

/** A failed write keeps its original counts and can be retried by the next waiter. */
function usageSettlement(
  record: (usage: Counts) => unknown,
  settled: (retry?: RetrySettlement) => void,
  unreported: Counts | undefined,
) {
  let charge: { retry: RetrySettlement; written: Promise<void> } | undefined
  const recordOnce = (counts: Counts) => {
    if (!charge) {
      const retry = async () => {
        await record(counts)
      }
      charge = { retry, written: retry().then(() => settled()) }
    }
    return charge.written
  }
  const finish = async () => {
    // Cancellation and upstream errors can bypass flush before providing counts.
    const written = charge?.written ?? (unreported && recordOnce(unreported))
    if (written) await written.catch(() => settled(charge?.retry))
    else settled()
  }
  return { recordOnce, finish }
}
