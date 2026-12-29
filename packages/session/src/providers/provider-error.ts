import type { ProviderId } from '@learnn/shared'

const MAX_ERROR_CHARS = 200

/** A new error for a failed provider call: no key, no `sk-` token, no cause, short message. */
export function providerError(id: ProviderId, error: unknown, apiKey: string): Error {
  const detail = (error instanceof Error ? error.message : String(error))
    .replaceAll(apiKey, '[redacted]')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
    .slice(0, MAX_ERROR_CHARS)
  return new Error(`${id} request failed: ${detail}`)
}
