import type { ConfigStore } from './config.js'
import type { CollaborationStore } from './collaboration.js'
import type { ConnectorsStore } from './connectors.js'
import type { ExecutionStore } from './execution.js'
import type { IntegrityStore } from './integrity.js'
import type { SessionStore } from './session.js'
import type { SlackStore } from './slack.js'
import type { TelegramStore } from './telegram.js'

export * from './integrity.js'
export * from './config.js'
export * from './secrets.js'
export * from './session.js'
export * from './collaboration.js'
export * from './execution.js'
export * from './connectors.js'
export * from './slack.js'
export * from './telegram.js'
export * from './budget-arithmetic.js'

/**
 * Storage ports (ADR-009). Ports are `Promise`-returning and owned by `shared`;
 * adapters (`packages/storage-sqlite`, later DynamoDB) live outside the core.
 *
 * Atomicity rule: there is no transaction/unit-of-work port. Every operation the
 * code needs to be atomic is ONE port method whose JSDoc states its guarantee as
 * exactly one of:
 *  - `conditional write`: applied only if a stated condition holds, else nothing is written;
 *  - `idempotent claim`: of N concurrent callers exactly one wins, the rest are refused;
 *  - `all-or-nothing write`: at most {@link ATOMIC_WRITE_LIMIT} items applied together.
 * Callers never rely on atomicity across two awaited port calls.
 */

/** DynamoDB `TransactWriteItems` limit; an all-or-nothing port method stays within it. */
export const ATOMIC_WRITE_LIMIT = 100

/** Driver failure surfaced by an adapter; never a partial write inside an atomic method. */
export class StorageError extends Error {
  override readonly name = 'StorageError'
  /** True when retrying the same call later can succeed (contention, throttling). */
  readonly transient: boolean
  constructor(message: string, options?: { cause?: unknown; transient?: boolean }) {
    super(message, options)
    this.transient = options?.transient ?? false
  }
}

/** Outcome of a conditional write or claim: refusal writes nothing. */
export type WriteOutcome<T = void> =
  | { applied: true; value: T }
  | { applied: false; reason: string }

/** The ports an adapter provides. Grows per bounded context. */
export interface StoragePorts {
  readonly integrity: IntegrityStore
  readonly session: SessionStore
  readonly collaboration: CollaborationStore
  readonly execution: ExecutionStore
  readonly connectors: ConnectorsStore
  readonly slack: SlackStore
  readonly telegram: TelegramStore
  readonly config: ConfigStore
}

/** A live adapter instance: its ports and a way to release it. */
export interface StorageHandle {
  readonly ports: StoragePorts
  close(): Promise<void>
}

/** Builds a fresh, empty adapter. The contract harness runs against one per test. */
export type StorageFactory = () => StorageHandle | Promise<StorageHandle>
