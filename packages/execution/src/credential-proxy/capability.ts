import { createHmac, timingSafeEqual } from 'node:crypto'

/** Run capability a session authenticates with: one job, one run, time-bound. */
export interface Capability {
  readonly jobId: string
  readonly runId: string
  readonly generation: number
  /** Epoch ms after which the capability is dead. */
  readonly expiresAt: number
}

export type CapabilityRejection = 'malformed' | 'forged' | 'expired' | 'revoked'

export type VerifyResult =
  | { readonly ok: true; readonly capability: Capability }
  | { readonly ok: false; readonly reason: CapabilityRejection }

const b64 = (buf: Buffer): string => buf.toString('base64url')
const keyOf = (c: Pick<Capability, 'jobId' | 'runId' | 'generation'>): string =>
  JSON.stringify([c.jobId, c.runId, c.generation])

/**
 * Issues and verifies HMAC-signed capability tokens (ADR-004, Safe Agent
 * Execution). Verification is in-process and fail-closed: anything that is not
 * a well-formed, correctly signed, unexpired, unrevoked token is rejected.
 */
export class CapabilityAuthority {
  private readonly revoked = new Set<string>()

  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {
    if (secret.length < 16) throw new Error('capability secret too short')
  }

  issue(input: { jobId: string; runId: string; generation: number; ttlMs: number }): string {
    const { ttlMs, ...bound } = input
    const capability: Capability = { ...bound, expiresAt: this.now() + ttlMs }
    const payload = b64(Buffer.from(JSON.stringify(capability)))
    return `${payload}.${this.sign(payload)}`
  }

  verify(token: string | undefined): VerifyResult {
    const parts = (token ?? '').split('.')
    const [payload, signature] = parts
    if (parts.length !== 2 || !payload || !signature) return { ok: false, reason: 'malformed' }
    const expected = Buffer.from(this.sign(payload))
    const given = Buffer.from(signature)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      return { ok: false, reason: 'forged' }
    }
    const capability = parseCapability(payload)
    if (capability === undefined) return { ok: false, reason: 'malformed' }
    if (this.now() >= capability.expiresAt) return { ok: false, reason: 'expired' }
    if (this.revoked.has(keyOf(capability))) return { ok: false, reason: 'revoked' }
    return { ok: true, capability }
  }

  /** Kill a capability (session ended) — never reusable afterwards. */
  revoke(capability: Pick<Capability, 'jobId' | 'runId' | 'generation'>): void {
    this.revoked.add(keyOf(capability))
  }

  private sign(payload: string): string {
    return b64(createHmac('sha256', this.secret).update(payload).digest())
  }
}

function parseCapability(payload: string): Capability | undefined {
  try {
    const v = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<Capability>
    if (
      typeof v.jobId === 'string' &&
      typeof v.runId === 'string' &&
      typeof v.generation === 'number' &&
      typeof v.expiresAt === 'number'
    ) {
      return { jobId: v.jobId, runId: v.runId, generation: v.generation, expiresAt: v.expiresAt }
    }
  } catch {
    // fall through: malformed
  }
  return undefined
}
