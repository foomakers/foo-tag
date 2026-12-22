import {
  UNAVAILABLE,
  type IntegrityStore,
  type Readable,
  type UncertainOperation,
} from '@learnn/shared'

export type { UncertainOperation }

/** Operations left in the `uncertain` state. */
export const readUncertainOperations = (store: IntegrityStore): Promise<Readable<number>> =>
  store.uncertainCount()

/** Age in ms of the newest backup record (`backups.created_at`); `null` when none yet. */
export async function readLastBackupAgeMs(
  store: IntegrityStore,
  now: Date = new Date(),
): Promise<Readable<number | null>> {
  const last = await store.lastBackupAt()
  if (!last.available) return UNAVAILABLE
  if (last.value === null) return { available: true, value: null }
  // SQLite datetime('now') is UTC without a zone marker.
  const at = last.value
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(' ', 'T')}Z`
  return { available: true, value: now.getTime() - Date.parse(iso) }
}

/** Uncertain operations, oldest first, for the Slack block and `agent status`. */
export const readUncertainOperationList = (
  store: IntegrityStore,
): Promise<Readable<readonly UncertainOperation[]>> => store.uncertainList()
