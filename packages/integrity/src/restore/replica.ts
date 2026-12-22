import { existsSync, renameSync, rmSync } from 'node:fs'
import { type Readable } from '@learnn/shared'
import type { ReplicaPoint, ReplicaPort } from './port.js'
import { openDbReadOnly } from '@learnn/storage-sqlite'

/** Newest valid replication point; `undefined` when none is usable. */
export function selectReplicaPoint(points: readonly ReplicaPoint[]): ReplicaPoint | undefined {
  return points
    .filter(p => !Number.isNaN(p.at.getTime()))
    .reduce<ReplicaPoint | undefined>((best, p) => (!best || p.at > best.at ? p : best), undefined)
}

/**
 * Age in ms of the newest replica point; `null` when the replica is empty.
 * Unreachable storage is `unavailable`, never a throw and never a fresh age.
 */
export async function readReplicaAgeMs(
  port: ReplicaPort,
  now: Date = new Date(),
): Promise<Readable<number | null>> {
  try {
    const point = selectReplicaPoint(await port.points())
    return { available: true, value: point ? now.getTime() - point.at.getTime() : null }
  } catch {
    return { available: false }
  }
}

export type RestoreOutcome =
  | { readonly restored: true; readonly point: ReplicaPoint; readonly elapsedMs: number }
  | { readonly restored: false; readonly reason: string }

export interface RestoreDeps {
  readonly port: ReplicaPort
  readonly now?: () => number
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function verifyDatabase(path: string): void {
  const db = openDbReadOnly(path)
  try {
    const rows = db.pragma('integrity_check') as { integrity_check: string }[]
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok')
      throw new Error('integrity_check failed')
  } finally {
    db.close()
  }
}

/**
 * Rebuild the database at `targetPath` (an empty host) from the newest replica point.
 * The replica is fetched and verified beside the target and renamed into place last, so a
 * crash at any earlier boundary leaves no database at `targetPath`.
 */
export async function restoreFromReplica(
  deps: RestoreDeps,
  targetPath: string,
): Promise<RestoreOutcome> {
  const clock = deps.now ?? Date.now
  if (existsSync(targetPath))
    return {
      restored: false,
      reason: `${targetPath} already exists; restore targets an empty host`,
    }
  const started = clock()
  const partial = `${targetPath}.restoring`
  rmSync(partial, { force: true })
  try {
    const point = selectReplicaPoint(await deps.port.points())
    if (!point) return { restored: false, reason: 'no replica point available' }
    await deps.port.fetch(point, partial)
    try {
      verifyDatabase(partial)
    } catch (err) {
      throw new Error(`verification failed: ${message(err)}`)
    }
    renameSync(partial, targetPath)
    return { restored: true, point, elapsedMs: clock() - started }
  } catch (err) {
    rmSync(partial, { force: true })
    return { restored: false, reason: message(err) }
  }
}
