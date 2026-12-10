/**
 * Parse a `Retry-After` header (delta-seconds or HTTP-date) to a delay in ms.
 * Absent or malformed input → `undefined` so the caller falls back to backoff.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (value === null || value === undefined) return undefined
  const v = value.trim()
  if (/^\d+$/.test(v)) return Number(v) * 1000
  if (!/^[A-Za-z]{3},/.test(v)) return undefined
  const at = Date.parse(v)
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs)
}
