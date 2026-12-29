import { checkSubscription } from '../environment/subscriptions.js'
import { isRecord, type Upstream } from './api.js'

const base = 'https://opencode.ai/inference/go/v1'
const userAgent = 'FooTag'
// Bound retained decoded response text, not the total length of a streaming reply.
const maxBufferedChars = 4 * 1024 * 1024
const maxBufferedEvents = 16_384
const assertBuffer = (chars: number, events = 0) => {
  if (chars > maxBufferedChars || events > maxBufferedEvents)
    throw new Error('invalid model response')
}
const usable = (key: string) => !!key && !/\s/.test(key) && checkSubscription('opencode-go', key).ok
const mediaType = (response: Response) =>
  response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()

/** The usage endpoint requires authentication. A public catalogue cannot verify a key. */
export async function checkOpenCodeGoKey(
  credential: string,
  transport: typeof fetch,
): Promise<'accepted' | 'refused' | 'unreachable'> {
  const key = credential.trim()
  if (!usable(key)) return 'refused'
  try {
    const response = await transport(`${base}/usage`, {
      method: 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${key}`, 'user-agent': userAgent },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok || mediaType(response) !== 'application/json') {
      await response.body?.cancel().catch(() => {})
      return response.status === 401 || response.status === 403 ? 'refused' : 'unreachable'
    }
    const data = await response.json()
    return isRecord(data) && isRecord(data['usage']) ? 'accepted' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}

function splitEcho(value: string, key: string) {
  const text = value.replaceAll(key, '[redacted]')
  let keep = Math.min(key.length - 1, text.length)
  while (keep && !key.startsWith(text.slice(-keep))) keep--
  const end = text.length - keep
  return { safe: text.slice(0, end), prefix: text.slice(end) }
}

function redactJson(value: unknown, key: string): unknown {
  if (typeof value === 'string') return value.replaceAll(key, '[redacted]')
  if (Array.isArray(value)) return value.map(item => redactJson(item, key))
  if (!isRecord(value)) return value
  const entries = Object.entries(value).map(
    ([name, item]) => [name.replaceAll(key, '[redacted]'), redactJson(item, key)] as const,
  )
  if (new Set(entries.map(([name]) => name)).size !== entries.length)
    throw new Error('invalid model response')
  return Object.fromEntries(entries)
}

function sanitizeJson(raw: string, key: string): string {
  try {
    return JSON.stringify(redactJson(JSON.parse(raw), key))
  } catch {
    // Do not expose parse errors: they can include the original provider content.
    throw new Error('invalid model response')
  }
}

/** Preserve the raw guard for SSE metadata and non-JSON data. */
function redact(key: string) {
  let pending = ''
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      const { safe, prefix } = splitEcho(pending + chunk, key)
      if (safe) controller.enqueue(safe)
      pending = prefix
    },
    flush(controller) {
      if (pending) controller.enqueue(pending)
    },
  })
}

function decodeEvent(frame: string, key: string) {
  const lines = frame.split(/\r\n|[\r\n]/)
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5))
  try {
    const event: unknown = JSON.parse(data.join('\n'))
    if (isRecord(event)) {
      const headers = lines.filter(line => !line.startsWith('data:'))
      const part = event['delta'] ?? event['content_block']
      return {
        type: event['type'],
        size: frame.length,
        index: event['index'],
        part: isRecord(part) ? part : {},
        render: () => [...headers, 'data: ' + JSON.stringify(redactJson(event, key))].join('\n'),
      }
    }
  } catch {
    // Comments, keep-alives and non-JSON frames still pass through the raw guard.
  }
  return { type: undefined, size: frame.length, index: undefined, part: {}, render: () => frame }
}

type Frame = ReturnType<typeof decodeEvent>
type Held = Map<string, { prefix: string; safe: string; frame: Frame }>

/** Only move a suffix out of its original event if it still could be part of an echo. */
function redactDelta(frame: Frame, held: Held, key: string) {
  const { part } = frame
  for (const field of ['text', 'thinking']) {
    const value = part[field]
    if (typeof value !== 'string') continue
    const previous = held.get(field)
    const { safe, prefix } = splitEcho((previous?.prefix ?? '') + value, key)
    const keep = previous && safe.startsWith(previous.prefix)
    if (previous && !keep) previous.frame.part[field] = previous.safe
    const current = keep ? safe.slice(previous.prefix.length) : safe
    part[field] = current + prefix
    if (prefix) held.set(field, { prefix, safe: current, frame })
    else held.delete(field)
  }
}

/**
 * A partial_json field is itself a fragment of nested JSON. Do not send any
 * fragment to pi until its content block ends and escaped values can be decoded.
 */
function redactToolInput(frame: Frame, inputs: Map<number, Frame[]>, key: string) {
  const index = frame.index
  if (typeof frame.part['partial_json'] === 'string') {
    if (typeof index !== 'number' || !Number.isSafeInteger(index))
      throw new Error('invalid model response')
    const fragments = inputs.get(index) ?? []
    fragments.push(frame)
    inputs.set(index, fragments)
  }
  if (frame.type !== 'content_block_stop' || typeof index !== 'number') return
  const fragments = inputs.get(index)
  if (!fragments) return
  const raw = fragments.map(item => item.part['partial_json']).join('')
  const safe = sanitizeJson(raw, key)
  // Keep event order and metadata; deliver the safe complete argument at its end.
  for (const fragment of fragments) fragment.part['partial_json'] = ''
  fragments[fragments.length - 1]!.part['partial_json'] = safe
  inputs.delete(index)
}

/** Pi joins decoded deltas, ignoring JSON framing and intervening pings. */
function redactEvents(key: string) {
  let buffer = ''
  const held: Held = new Map()
  const inputs = new Map<number, Frame[]>()
  const queue: Frame[] = []
  let queuedChars = 0
  function accept(raw: string, controller: TransformStreamDefaultController<string>) {
    assertBuffer(queuedChars + raw.length, queue.length + 1)
    const frame = decodeEvent(raw, key)
    queue.push(frame)
    queuedChars += frame.size
    redactDelta(frame, held, key)
    redactToolInput(frame, inputs, key)
    if (frame.type === 'message_delta' || frame.type === 'message_stop') held.clear()
    const pending = new Set([...held.values()].map(value => value.frame))
    for (const fragments of inputs.values()) pending.add(fragments[0]!)
    while (queue.length && !pending.has(queue[0]!)) {
      const next = queue.shift()!
      queuedChars -= next.size
      controller.enqueue(next.render() + '\n\n')
    }
  }
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      const frames = (buffer + chunk).split(/\r?\n\r?\n|\r\r/)
      buffer = frames.pop()!
      for (const frame of frames) accept(frame, controller)
      assertBuffer(queuedChars + buffer.length, queue.length)
    },
    flush(controller) {
      if (buffer) accept(buffer, controller)
      if (inputs.size) throw new Error('invalid model response')
      for (const frame of queue) controller.enqueue(frame.render() + '\n\n')
    },
  })
}

async function readBoundedJson(body: ReadableStream<Uint8Array<ArrayBuffer>>) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text
      assertBuffer(text.length + value.length)
      text += value
    }
  } catch {
    await reader.cancel().catch(() => {})
    throw new Error('invalid model response')
  } finally {
    reader.releaseLock()
  }
}

async function sanitized(response: Response, key: string): Promise<Response> {
  const { status, body } = response
  const type = mediaType(response)
  if (!response.ok || !body || (type !== 'text/event-stream' && type !== 'application/json')) {
    void body?.cancel().catch(() => {})
    return new Response(null, { status: response.ok ? 502 : status })
  }
  if (type === 'application/json') {
    const safe = sanitizeJson(await readBoundedJson(body), key)
    return new Response(safe, { status, headers: { 'content-type': type } })
  }
  const stream = body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(redactEvents(key))
    .pipeThrough(redact(key))
    .pipeThrough(new TextEncoderStream())
  return new Response(stream, { status, headers: { 'content-type': type } })
}

export function openCodeGoForwarder(
  credential: string,
  session: string,
  transport: typeof fetch,
): Upstream {
  const key = credential.trim()
  if (!usable(key)) throw new Error('model route unavailable')
  return {
    // Flat tariff. The Messages response supplies the actual input and output counts.
    countTokens: async () => 0,
    inputBound: async () => null,
    async forward(body, beta, signal) {
      try {
        const response = await transport(`${base}/messages`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            'user-agent': userAgent,
            'x-opencode-session': session,
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            ...(beta && { 'anthropic-beta': beta }),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
        })
        return await sanitized(response, key)
      } catch {
        return new Response(null, { status: 502 })
      }
    },
  }
}
