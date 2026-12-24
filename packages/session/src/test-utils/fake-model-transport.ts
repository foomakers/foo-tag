export type TransportScript =
  | { json: unknown; status?: number }
  | { status: number; body: string; statusText?: string }
  | { throws: unknown }
  | { hang: true }

export interface RecordedRequest {
  url: string
  init: RequestInit
  body: unknown
}

/** A recording fake `fetch`: scripts a JSON reply, a raw status + body, a throw, or a hang. */
export function fakeModelTransport(script: TransportScript) {
  const calls: RecordedRequest[] = []
  const fetchFake = async (input: string | URL | Request, init: RequestInit = {}) => {
    const raw = typeof init.body === 'string' ? init.body : undefined
    calls.push({ url: String(input), init, body: raw ? (JSON.parse(raw) as unknown) : undefined })
    if ('throws' in script) throw script.throws
    if ('hang' in script) {
      return new Promise<Response>((_, reject) => {
        const { signal } = init
        if (signal?.aborted) return reject(signal.reason)
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    if ('json' in script) return Response.json(script.json, { status: script.status ?? 200 })
    const { body, status, statusText } = script
    return new Response(body, { status, ...(statusText && { statusText }) })
  }
  return { fetch: fetchFake as typeof fetch, calls }
}
