import type { ProviderId } from '@learnn/shared'
import {
  invalid,
  isLimit,
  isRecord,
  refused,
  type ModelApi,
  type ModelRoute,
  type Upstream,
} from './api.js'

const BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
} as const
export type ResponsesProvider = keyof typeof BASE_URLS & ProviderId

/** Everything pi 1.4.0 sends. An unknown field could change model, provider, price or storage. */
const FIELDS = new Set([
  'model',
  'input',
  'stream',
  'store',
  'max_output_tokens',
  'tools',
  'tool_choice',
  'reasoning',
  'include',
  'temperature',
  'prompt_cache_key',
  'prompt_cache_retention',
  'prompt_cache_options',
])
/** An item without a type is a message. */
const ITEMS = new Set([undefined, 'message', 'reasoning', 'function_call', 'function_call_output'])
const FINAL = new Set(['response.completed', 'response.incomplete', 'response.failed'])
const TIMEOUT_MS = 10 * 60_000
const MAX_ERROR_CHARS = 2_000

const every = (list: unknown, check: (item: Record<string, unknown>) => boolean) =>
  list === undefined || (Array.isArray(list) && list.every(item => isRecord(item) && check(item)))

function matchesRoute(body: Record<string, unknown>, { model, effort }: ModelRoute): boolean {
  const { reasoning } = body
  return (
    body['model'] === model &&
    Object.keys(body).every(field => FIELDS.has(field)) &&
    body['store'] !== true &&
    (isRecord(reasoning) ? reasoning['effort'] : reasoning) === effort &&
    every(body['tools'], tool => tool['type'] === 'function') &&
    every(body['input'], item => ITEMS.has(item['type'] as string | undefined))
  )
}

/** The Responses API, shared by OpenAI and OpenRouter. */
export const responsesApi = (route: ModelRoute): ModelApi => ({
  paths: ['/v1/responses'],
  validate: ({ body }) => {
    if (!isRecord(body)) return invalid
    if (!matchesRoute(body, route)) return refused
    const { max_output_tokens: maxOutputTokens } = body
    return isLimit(maxOutputTokens) ? { body, beta: undefined, maxOutputTokens } : invalid
  },
  readUsage: (event, usage) => {
    if (!isRecord(event) || !FINAL.has(String(event['type']))) return false
    const { response } = event
    if (isRecord(response) && isRecord(response['usage'])) Object.assign(usage, response['usage'])
    return true
  },
  chargesUnreported: true,
})

/** What the sandbox may read of a refusal: never a key, nothing at all about credentials. */
async function sanitized(response: Response, apiKey: string): Promise<Response> {
  const { status } = response
  const detail = status === 401 || status === 403 ? '' : await response.text()
  await response.body?.cancel().catch(() => {})
  const text = detail
    .replaceAll(apiKey, '[redacted]')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
    .slice(0, MAX_ERROR_CHARS)
  return new Response(text, { status, headers: { 'content-type': 'text/plain' } })
}

/** No count endpoint is trusted: the configured ceiling is what every prompt may cost. */
export function responsesForwarder(
  {
    provider,
    apiKey,
    inputLimit,
  }: { provider: ResponsesProvider; apiKey: string; inputLimit: number },
  transport: typeof fetch = fetch,
): Upstream {
  return {
    countTokens: async () => inputLimit,
    inputBound: async () => inputLimit,
    forward: async (body, _beta, signal) => {
      const { reasoning, ...rest } = body as Record<string, unknown>
      const sent = isRecord(reasoning)
        ? { ...rest, reasoning: { effort: reasoning['effort'] } }
        : rest
      const response = await transport(`${BASE_URLS[provider]}/responses`, {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(sent),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      })
      return response.ok ? response : sanitized(response, apiKey)
    },
  }
}
