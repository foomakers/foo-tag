export type ProxyAuditOutcome =
  | 'ok'
  | 'rejected-auth'
  | 'rejected-grant'
  | 'rejected-no-key'
  | 'upstream-error'

/** Credential-proxy audit row. Deliberately has no body field: bodies are never recorded. */
export interface ProxyAuditRecord {
  readonly method: string
  readonly path: string
  readonly outcome: ProxyAuditOutcome
  readonly bytes?: number
}

/** Credential-proxy audit log: append-only, in call order. */
export interface ProxyAuditSink {
  /** Stores only the typed fields: extra properties (e.g. a body) are never persisted. */
  record(entry: ProxyAuditRecord): Promise<void>
}

/** Model-proxy call metadata. Never a prompt or response body. */
export interface ProxyCallMetadata {
  job: string
  run: string
  generation: number
  method: string
  path: string
  outcome:
    | 'forward'
    | 'rejected-capability'
    | 'refused-provider'
    | 'refused-budget'
    | 'invalid-request'
  bytes: number
  timestamp: number
}

/** Model-proxy audit log: append-only, read back in append order. */
export interface ModelProxyAudit {
  /** Stores only the metadata fields: extra properties (e.g. a body) are never persisted. */
  append(row: ProxyCallMetadata): Promise<void>
  rows(): Promise<ProxyCallMetadata[]>
}

/** Execution ports: the proxies' audit logs. */
export interface ExecutionStore {
  readonly proxyAudit: ProxyAuditSink
  readonly modelAudit: ModelProxyAudit
}
