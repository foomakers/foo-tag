import { z } from 'zod'
import type { Readable } from '../read.js'
import type { TrackerId } from '../tracker.js'

/** Why a connector is unavailable. `revoked` never retries; it needs a new key. */
export type UnavailableReason = 'revoked' | 'transient-timeout'

export interface ConnectorState {
  readonly connector: string
  readonly status: 'available' | 'unavailable'
  readonly reason?: UnavailableReason
  readonly updatedAt: string
}

/** Persisted per-connector availability; each connector is tracked independently. */
export interface ConnectorStateStore {
  markUnavailable(connector: string, reason: UnavailableReason): Promise<void>
  markAvailable(connector: string): Promise<void>
  /** Unknown connectors read as available. */
  get(connector: string): Promise<ConnectorState>
  /** Skills on an unavailable connector are blocked (revoked key: no execution at all). */
  isBlocked(connector: string): Promise<boolean>
  list(): Promise<ConnectorState[]>
}

export type QueueStatus = 'queued' | 'running' | 'done' | 'blocked'

export interface QueueItem {
  /** Enqueue sequence: FIFO order within a connector. */
  readonly id: number
  readonly connector: string
  readonly payload: string
  readonly status: QueueStatus
}

/**
 * Durable FIFO per connector, ordered by enqueue sequence (`id`), never by timestamp.
 * An item leaves `queued` only through an explicit `markDone` / `markBlocked`: a failure never drops it.
 */
export interface WorkQueue {
  /** Process start: items left `running` have no live owner and become `queued` again, in place; returns how many. */
  recoverRunning(): Promise<number>
  /** Appends at the tail; returns the item's sequence. */
  enqueue(connector: string, payload: string): Promise<number>
  /** Oldest queued item, or `undefined`. */
  peek(connector: string): Promise<QueueItem | undefined>
  /**
   * Idempotent claim: the oldest queued item becomes `running` unless the connector already has
   * one running. Of N concurrent callers at most one wins (one drainer per connector: FIFO, at-most-once).
   */
  claim(connector: string): Promise<QueueItem | undefined>
  /** Conditional write running → queued (terminal failure): the item stays in place. */
  release(id: number): Promise<void>
  /** Conditional write queued|running → done; idempotent. */
  markDone(id: number): Promise<void>
  /** Conditional write queued|running → blocked: held for an admin (e.g. integrity refuses a silent replay). */
  markBlocked(id: number): Promise<void>
  depth(connector: string): Promise<number>
  blocked(connector: string): Promise<number>
}

/** The tracker answered in a thread for one repository of a channel, persisted across restarts. */
export interface ChannelTrackerStore {
  get(teamId: string, channelId: string, repo: string): Promise<TrackerId | undefined>
  /** Upsert: the latest answer wins. */
  set(teamId: string, channelId: string, repo: string, tracker: TrackerId): Promise<void>
}

export interface ConnectorSummary {
  readonly connector: string
  readonly status: 'available' | 'unavailable'
  readonly reason?: UnavailableReason
  readonly queued: number
  readonly blocked: number
}

/** Read-only connector views (admin `status`). */
export interface ConnectorReads {
  /** Per-connector state + queue counts; "not available" when the read model is absent. */
  states(): Promise<Readable<ConnectorSummary[]>>
}

/** One audited Connector tool call: names and outcome only, never arguments, bodies or keys. */
export const connectorCallRecordSchema = z.strictObject({
  channelId: z.string().min(1),
  threadTs: z.string().min(1),
  userId: z.string().min(1),
  connector: z.string().min(1),
  tool: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  outcome: z.enum([
    'ok',
    'rejected-grant',
    'rejected-no-key',
    'upstream-error',
    'not-sent',
    'uncertain',
  ]),
  at: z.iso.datetime(),
})
export type ConnectorCallRecord = z.infer<typeof connectorCallRecordSchema>

export interface ConnectorAuditLog {
  /** Rejects (nothing written) a record failing the schema. */
  append(record: ConnectorCallRecord): Promise<void>
  /** Records in append order. */
  list(): Promise<ConnectorCallRecord[]>
}

/** Connector ports: availability, durable work queue, channel tracker answers, reads. */
export interface ConnectorsStore {
  readonly state: ConnectorStateStore
  readonly queue: WorkQueue
  readonly channelTrackers: ChannelTrackerStore
  readonly reads: ConnectorReads
  readonly audit: ConnectorAuditLog
}
