/** A Slack delivery's identity: the raw event log's idempotency key. */
export interface RawEventKey {
  readonly teamId: string
  readonly channelId: string
  readonly eventId: string
}

export interface PersistResult {
  /** False when the same (team, channel, event) was already recorded (a retry). */
  isNew: boolean
}

/** The raw event log: every delivery is written here before the ack. */
export interface RawEventStore {
  /**
   * Idempotent claim on `key`: of N concurrent calls exactly one is `isNew` and stores
   * `payload`; the rest write nothing. `changePending` marks an edit/delete still to process.
   */
  persist(key: RawEventKey, payload: object, changePending: boolean): Promise<PersistResult>
  /** True while the change recorded under `key` has not been processed. */
  isChangePending(key: RawEventKey): Promise<boolean>
  /** Conditional write: clears the pending mark; nothing is written when already cleared. */
  clearChangePending(key: RawEventKey): Promise<void>
  /** Conditional write: stores `threadTs` only when no refusal is deferred for `key`. */
  deferRefusal(key: RawEventKey, threadTs: string): Promise<void>
  /** Idempotent claim: of N concurrent calls exactly one takes the deferred thread. */
  claimRefusal(key: RawEventKey): Promise<string | undefined>
}

/** Slack ports: the raw event log. */
export interface SlackStore {
  readonly rawEvents: RawEventStore
}
