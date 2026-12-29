import type { ProviderId } from '@learnn/shared'

export type KeyVerdict = 'accepted' | 'refused' | 'unreachable'

const TIMEOUT_MS = 10_000

const bearer = (key: string) => ({ authorization: `Bearer ${key}` })

/** Each provider's authenticated model list; OpenRouter's plain `/models` answers without a key. */
const MODEL_LIST: Record<
  ProviderId,
  { url: string; headers: (key: string) => Record<string, string> }
> = {
  anthropic: {
    url: 'https://api.anthropic.com/v1/models',
    headers: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  },
  openai: { url: 'https://api.openai.com/v1/models', headers: bearer },
  openrouter: { url: 'https://openrouter.ai/api/v1/models/user', headers: bearer },
}

/** Asks the provider for its models with the key; never throws, so no error can quote the key. */
export async function checkProviderKey(
  id: ProviderId,
  key: string,
  fetcher: typeof fetch = fetch,
): Promise<KeyVerdict> {
  const { url, headers } = MODEL_LIST[id]
  try {
    const res = await fetcher(url, {
      headers: headers(key),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    await res.body?.cancel()
    if (res.ok) return 'accepted'
    return res.status === 401 || res.status === 403 ? 'refused' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}
