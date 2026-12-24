import type { Effort, ProviderId } from '@learnn/shared'
import type { Budget } from '../budget/index.js'
import type { ModelClient } from '../coordinator.js'
import { budgetedRequest, outputCap } from '../model-request.js'

const BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
} as const
const DEFAULT_MAX_OUTPUT_TOKENS = 1024
const TIMEOUT_MS = 120_000
const MAX_ERROR_CHARS = 200

interface Usage {
  inputTokens: number
  outputTokens: number
}

/** Client over the Responses API, shared by OpenAI and OpenRouter. No retries, no SDK. */
export class OpenAiCompatibleClient implements ModelClient {
  readonly #apiKey: string
  readonly #fetch: typeof fetch
  readonly #id: keyof typeof BASE_URLS

  constructor(
    provider: { id: keyof typeof BASE_URLS & ProviderId; apiKey: string; fetch?: typeof fetch },
    private readonly model: {
      id: string
      inputLimit?: number | undefined
      supportsEffort?: boolean | undefined
      effort?: Effort | undefined
    },
    private readonly budget: Budget,
    private readonly run: { runId: string; jobId: string },
  ) {
    this.#id = provider.id
    this.#apiKey = provider.apiKey
    this.#fetch = provider.fetch ?? fetch
  }

  async complete(
    prompt: string,
    signal?: AbortSignal,
    options?: { maxOutputTokens: number; system: string },
  ): Promise<string> {
    const { id, inputLimit, supportsEffort, effort } = this.model
    // A model that supports effort reasons even when unset: budget the medium allowance.
    const sent = supportsEffort ? (effort ?? 'medium') : undefined
    const cap = outputCap(options?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, sent)
    const body = {
      model: id,
      input: prompt,
      ...(options && { instructions: options.system }),
      max_output_tokens: cap,
      ...(supportsEffort && effort && { reasoning: { effort } }),
      store: false,
    }
    const text = await budgetedRequest(
      { budget: this.budget, run: this.run, model: id },
      {
        maxOutputTokens: cap,
        signal,
        promptTokens: async () => inputLimit ?? null,
        send: async () => {
          const { text, usage } = parseResponse(await this.#post(body, signal), this.#id)
          return { value: text, usage }
        },
      },
    )
    // The usage is already recorded; a failed or empty answer is still an error.
    if (!text) throw new Error(`${this.#id} returned no answer`)
    return text
  }

  async #post(body: object, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    let response: Response
    try {
      response = await this.#fetch(`${BASE_URLS[this.#id]}/responses`, {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${this.#apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`)
      }
      return (await response.json()) as unknown
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`${this.#id} request failed: ${this.#redact(detail)}`)
    }
  }

  /** Strip the key and any `sk-` token, then cut the message short. */
  #redact(message: string): string {
    return message
      .split(this.#apiKey)
      .join('[redacted]')
      .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
      .slice(0, MAX_ERROR_CHARS)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

/** Read text and usage from a Responses body, tolerating unknown fields. */
function parseResponse(json: unknown, id: string): { text: string; usage: Usage | undefined } {
  if (!isRecord(json)) throw new Error(`${id} returned an invalid response`)
  // A failed generation has no answer, but its tokens are still billed.
  const failed = Boolean(json['error']) || json['status'] === 'failed'
  const output = !failed && Array.isArray(json['output']) ? (json['output'] as unknown[]) : []
  const parts = output
    .filter(isRecord)
    .filter(item => item['type'] === 'message' && Array.isArray(item['content']))
    .flatMap(item => item['content'] as unknown[])
  const text = parts
    .filter(isRecord)
    .map(part =>
      part['type'] === 'output_text' && typeof part['text'] === 'string' ? part['text'] : '',
    )
    .join('')
  const u = json['usage']
  const usage =
    isRecord(u) && isCount(u['input_tokens']) && isCount(u['output_tokens'])
      ? { inputTokens: u['input_tokens'], outputTokens: u['output_tokens'] }
      : undefined
  return { text, usage }
}
