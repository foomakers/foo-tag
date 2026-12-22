import { redactToken } from './redact.js'

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

/**
 * A Bot API failure. `posted: false` confirms the request was rejected (nothing sent);
 * `retryAt` (ms epoch) is set when Telegram rate limited the call. Never carries the token.
 */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly posted?: false,
    readonly retryAt?: number,
  ) {
    super(message)
    this.name = 'TelegramApiError'
  }
}

export interface TelegramApiOptions {
  token: string
  fetch?: FetchLike
  baseUrl?: string
  now?: () => number
  /** Receives method names and outcomes only — never URLs. */
  log?: (line: string) => void
}

interface ApiEnvelope<T> {
  ok: boolean
  result?: T
  error_code?: number
  description?: string
  parameters?: { retry_after?: number; migrate_to_chat_id?: number }
}

export interface UploadedDocument {
  name: string
  content: string
}

/** Minimal typed `fetch` client of the Telegram Bot API. */
export class TelegramApi {
  private readonly fetchFn: FetchLike
  private readonly now: () => number
  private readonly base: string

  constructor(private readonly options: TelegramApiOptions) {
    this.fetchFn = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.base = options.baseUrl ?? 'https://api.telegram.org'
  }

  call<T = unknown>(method: string, params: object = {}, signal?: AbortSignal): Promise<T> {
    return this.send<T>(method, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      ...(signal && { signal }),
    })
  }

  sendDocument(params: Record<string, string | number>, file: UploadedDocument): Promise<unknown> {
    const form = new FormData()
    for (const [key, value] of Object.entries(params)) form.append(key, String(value))
    form.append('document', new Blob([file.content]), file.name)
    return this.send('sendDocument', { body: form })
  }

  private async send<T>(method: string, init: RequestInit): Promise<T> {
    const { token } = this.options
    let envelope: ApiEnvelope<T>
    try {
      const response = await this.fetchFn(`${this.base}/bot${token}/${method}`, {
        method: 'POST',
        ...init,
      })
      envelope = (await response.json()) as ApiEnvelope<T>
    } catch (error) {
      // Network and parse failures are ambiguous (the call may have landed): no `posted`.
      const reason = error instanceof Error ? error.message : String(error)
      this.options.log?.(`${method} failed`)
      throw new TelegramApiError(`${method}: ${redactToken(reason, token)}`)
    }
    if (envelope.ok) return envelope.result as T
    const retryAfter = envelope.parameters?.retry_after
    const retryAt = retryAfter === undefined ? undefined : this.now() + retryAfter * 1000
    this.options.log?.(`${method} rejected (${envelope.error_code})`)
    throw new TelegramApiError(
      `${method}: ${redactToken(envelope.description ?? 'request failed', token)}`,
      envelope.error_code,
      false,
      retryAt,
    )
  }
}
