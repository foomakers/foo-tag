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

/** Hold only a possible prefix of the key across chunks, so SSE events flow immediately. */
function redact(key: string) {
  let pending = ''
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      const text = (pending + chunk).replaceAll(key, '[redacted]')
      let keep = Math.min(key.length - 1, text.length)
      while (keep && !key.startsWith(text.slice(-keep))) keep--
      const end = text.length - keep
      if (end) controller.enqueue(text.slice(0, end))
      pending = text.slice(end)
    },
    flush(controller) {
      if (pending) controller.enqueue(pending)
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
  const stream = body
    .pipeThrough(new TextDecoderStream())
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
