import type { FetchLike } from '../api.js'

export interface RecordedCall {
  method: string
  params: Record<string, unknown>
  /** Multipart file parts, when the call uploaded a document. */
  files: Array<{ field: string; name: string; content: string }>
  url: string
}

type Reply = { status: number; body: unknown } | { throws: Error }

/** In-memory Bot API over a `fetch` stub: queued updates, recorded calls, scripted failures. */
export class FakeTelegram {
  readonly calls: RecordedCall[] = []
  private readonly updates: Array<Record<string, unknown> & { update_id: number }> = []
  private readonly scripted = new Map<string, Reply[]>()
  private nextMessageId = 1000
  private held = false

  /** Subsequent `getUpdates` never return: parks a polling loop at the end of a test. */
  hold(): void {
    this.held = true
  }

  /** Queue an update; `update_id` is assigned when absent. */
  enqueue(update: Record<string, unknown> & { update_id?: number }): number {
    const id = update.update_id ?? (this.updates.at(-1)?.update_id ?? 0) + 1
    this.updates.push({ ...update, update_id: id })
    return id
  }

  /** The next call of `method` gets this reply instead of the default success. */
  script(method: string, reply: Reply): void {
    this.scripted.set(method, [...(this.scripted.get(method) ?? []), reply])
  }

  callsOf(method: string): RecordedCall[] {
    return this.calls.filter(call => call.method === method)
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = String(input)
    const method = url.split('/').at(-1) ?? ''
    const { params, files } = await readBody(init?.body)
    this.calls.push({ method, params, files, url })
    if (method === 'getUpdates' && this.held) return new Promise<Response>(() => {})
    const reply = this.scripted.get(method)?.shift()
    if (reply && 'throws' in reply) throw reply.throws
    if (reply) return respond(reply.status, reply.body)
    return respond(200, { ok: true, result: this.handle(method, params) })
  }

  private handle(method: string, params: Record<string, unknown>): unknown {
    if (method === 'getUpdates') {
      const offset = Number(params['offset'] ?? 0)
      return this.updates.filter(u => u.update_id >= offset)
    }
    if (method === 'sendMessage' || method === 'sendDocument')
      return { message_id: this.nextMessageId++, chat: { id: params['chat_id'] } }
    return true
  }
}

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function readBody(body: unknown): Promise<Pick<RecordedCall, 'params' | 'files'>> {
  if (typeof body === 'string')
    return { params: JSON.parse(body) as Record<string, unknown>, files: [] }
  const params: Record<string, unknown> = {}
  const files: RecordedCall['files'] = []
  if (body instanceof FormData) {
    for (const [field, value] of body.entries()) {
      if (typeof value === 'string') params[field] = value
      else files.push({ field, name: value.name, content: await value.text() })
    }
  }
  return { params, files }
}
