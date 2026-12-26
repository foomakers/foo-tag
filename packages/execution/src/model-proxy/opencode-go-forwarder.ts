import { checkSubscription } from '../environment/subscriptions.js'
import { isRecord, type Upstream } from './api.js'

const base = 'https://opencode.ai/inference/go/v1'
const userAgent = 'FooTag'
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

/** Preserve the raw guard for JSON, SSE metadata and non-JSON data. */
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

function decodeEvent(frame: string) {
  const lines = frame.split(/\r\n|[\r\n]/)
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5))
  try {
    const event: unknown = JSON.parse(data.join('\n'))
    if (isRecord(event)) {
      const headers = lines.filter(line => !line.startsWith('data:'))
      const part = event['delta'] ?? event['content_block']
      return {
        type: event['type'],
        part: isRecord(part) ? part : {},
        render: () => [...headers, 'data: ' + JSON.stringify(event)].join('\n'),
      }
    }
  } catch {
    // Comments, keep-alives and non-JSON frames still pass through the raw guard.
  }
  return { type: undefined, part: {}, render: () => frame }
}

type Frame = ReturnType<typeof decodeEvent>
type Held = Map<string, { prefix: string; safe: string; frame: Frame }>

/** Only move a suffix out of its original event if it still could be part of an echo. */
function redactDelta(frame: Frame, held: Held, key: string) {
  const { part } = frame
  for (const field of ['text', 'thinking', 'partial_json']) {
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

/** Pi joins decoded deltas, ignoring JSON framing and intervening pings. */
function redactEvents(key: string) {
  let buffer = ''
  const held: Held = new Map()
  const queue: Frame[] = []
  function accept(raw: string, controller: TransformStreamDefaultController<string>) {
    const frame = decodeEvent(raw)
    queue.push(frame)
    redactDelta(frame, held, key)
    if (frame.type === 'message_delta' || frame.type === 'message_stop') held.clear()
    const pending = new Set([...held.values()].map(value => value.frame))
    while (queue.length && !pending.has(queue[0]!))
      controller.enqueue(queue.shift()!.render() + '\n\n')
  }
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      const frames = (buffer + chunk).split(/\r?\n\r?\n|\r\r/)
      buffer = frames.pop()!
      for (const frame of frames) accept(frame, controller)
    },
    flush(controller) {
      if (buffer) accept(buffer, controller)
      for (const frame of queue) controller.enqueue(frame.render() + '\n\n')
    },
  })
}

function sanitized(response: Response, key: string): Response {
  const { status, body } = response
  const type = mediaType(response)
  if (!response.ok || !body || (type !== 'text/event-stream' && type !== 'application/json')) {
    void body?.cancel().catch(() => {})
    return new Response(null, { status: response.ok ? 502 : status })
  }
  const decoded = body.pipeThrough(new TextDecoderStream())
  const stream = (type === 'text/event-stream' ? decoded.pipeThrough(redactEvents(key)) : decoded)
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
        return sanitized(response, key)
      } catch {
        return new Response(null, { status: 502 })
      }
    },
  }
}
