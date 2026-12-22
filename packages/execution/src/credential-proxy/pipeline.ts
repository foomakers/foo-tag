import type { AuditOutcome, AuditSink } from './audit.js'
import type { CapabilityAuthority } from './capability.js'

/** Connector → operations the proxy may forward (grant check). */
export type Grants = Readonly<Record<string, readonly string[]>>

/** Real keys, read server-side only (service environment). */
export type KeyStore = (connector: string) => string | undefined

/** The company tool behind a connector; receives the injected key. */
export interface Upstream {
  call(connector: string, operation: string, args: unknown, key: string): Promise<unknown>
}

export interface ProxyCall {
  readonly method: string
  readonly path: string
  readonly token: string | undefined
  readonly connector: string
  readonly operation: string
  readonly args: unknown
}

export type ProxyResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly reason: 'unauthenticated' | 'not-granted' | 'unavailable' }

export interface PipelineDeps {
  readonly authority: CapabilityAuthority
  readonly grants: Grants
  readonly keys: KeyStore
  readonly upstream: Upstream
  readonly audit: AuditSink
}

export interface Pipeline {
  call(call: ProxyCall): Promise<ProxyResult>
  /** Token check only (non-call requests); audited, fail-closed. */
  authenticate(token: string | undefined, method: string, path: string): Promise<boolean>
  /** Authenticated request for something not granted: audited as rejected-grant. False when unauthenticated. */
  rejectGrant(token: string | undefined, method: string, path: string): Promise<boolean>
}

/**
 * The single enforcement path: verify capability → grant check → inject the
 * real key server-side → forward. Any failure rejects with no key touched, and
 * every outcome is audited. The key is never part of a result.
 */
export function createPipeline(deps: PipelineDeps): Pipeline {
  const audit = (method: string, path: string, outcome: AuditOutcome, bytes?: number) =>
    deps.audit.record({ method, path, outcome, ...(bytes === undefined ? {} : { bytes }) })

  return {
    async authenticate(token, method, path) {
      const ok = deps.authority.verify(token).ok
      if (!ok) await audit(method, path, 'rejected-auth')
      return ok
    },
    async rejectGrant(token, method, path) {
      if (!deps.authority.verify(token).ok) {
        await audit(method, path, 'rejected-auth')
        return false
      }
      await audit(method, path, 'rejected-grant')
      return true
    },
    async call({ method, path, token, connector, operation, args }) {
      if (!deps.authority.verify(token).ok) {
        await audit(method, path, 'rejected-auth')
        return { ok: false, reason: 'unauthenticated' }
      }
      if (!(deps.grants[connector] ?? []).includes(operation)) {
        await audit(method, path, 'rejected-grant')
        return { ok: false, reason: 'not-granted' }
      }
      const key = deps.keys(connector)
      if (key === undefined) {
        await audit(method, path, 'rejected-no-key')
        return { ok: false, reason: 'unavailable' }
      }
      try {
        const result = await deps.upstream.call(connector, operation, args, key)
        await audit(method, path, 'ok', JSON.stringify(result ?? null).length)
        return { ok: true, result }
      } catch {
        await audit(method, path, 'upstream-error')
        return { ok: false, reason: 'unavailable' }
      }
    },
  }
}
