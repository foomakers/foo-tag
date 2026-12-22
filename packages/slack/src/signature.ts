import { createHmac, timingSafeEqual } from 'node:crypto'

const MAX_AGE_SECONDS = 300

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing-header' | 'stale-timestamp' | 'bad-signature' }

export interface SignedRequest {
  /** The raw body, byte for byte as received. */
  body: string
  headers: Record<string, string | undefined>
  signingSecret: string
  nowSeconds: number
}

/** Slack v0 request signature: HMAC-SHA256 over `v0:<timestamp>:<body>`, 5-minute window. */
export function verifySlackRequest(req: SignedRequest): SignatureResult {
  const lower = Object.fromEntries(
    Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
  )
  const timestamp = lower['x-slack-request-timestamp']
  const signature = lower['x-slack-signature']
  if (!timestamp || !signature) return { ok: false, reason: 'missing-header' }
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || Math.abs(req.nowSeconds - ts) > MAX_AGE_SECONDS)
    return { ok: false, reason: 'stale-timestamp' }
  const expected = Buffer.from(
    `v0=${createHmac('sha256', req.signingSecret).update(`v0:${timestamp}:${req.body}`).digest('hex')}`,
  )
  const given = Buffer.from(signature)
  return given.length === expected.length && timingSafeEqual(given, expected)
    ? { ok: true }
    : { ok: false, reason: 'bad-signature' }
}
