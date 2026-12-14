/** One restorable replication point (a Litestream v0.5 txid). */
export interface ReplicaPoint {
  readonly id: string
  /** When the replica last received data for this point. */
  readonly at: Date
}

/** The replica store as seen by recovery; credentials live in the adapter, never here. */
export interface ReplicaPort {
  points(): Promise<readonly ReplicaPoint[]>
  /** Write the SQLite database for `point` to `targetPath`. */
  fetch(point: ReplicaPoint, targetPath: string): Promise<void>
}
