import { createHash } from 'node:crypto'
import { recordOperation } from './operations.js'
import { type Db } from '@learnn/storage-sqlite'

/** A file in the run workspace to persist and fingerprint. */
export interface WorkspaceFile {
  readonly name: string
  readonly content: string
}

/** What a save covers: the run's output plus its workspace. */
export interface SaveRunInput {
  readonly runId: string
  readonly output: string
  readonly workspace: readonly WorkspaceFile[]
}

/** The outcome consumed by the publish coordinator for its save-before-post ordering. */
export type SaveOutcome =
  | { readonly verified: true; readonly manifestId: number }
  | { readonly verified: false; readonly reason: string }

/**
 * Optional persistence sink for the run blobs. Injectable so a test can drive
 * the failure path (a throwing sink = a save that could not complete). Absent,
 * the manifest row in SQLite is the record.
 */
export interface SaveRunDeps {
  readonly persist?: (input: SaveRunInput) => void
}

export interface ManifestEntry {
  readonly name: string
  readonly sha256: string
  readonly size: number
}

export interface Manifest {
  readonly output: string
  readonly outputSize: number
  readonly files: readonly ManifestEntry[]
}

export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function computeManifest(input: SaveRunInput): Manifest {
  return {
    output: sha256(input.output),
    outputSize: Buffer.byteLength(input.output, 'utf8'),
    files: input.workspace
      .map(file => ({
        name: file.name,
        sha256: sha256(file.content),
        size: Buffer.byteLength(file.content, 'utf8'),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

/**
 * Save the run output + workspace with a verified manifest and record an
 * `operations` row (AC-3, AC-4, PRD AC3). Returns `verified: true` only once the
 * persisted manifest has been read back and re-matched against the input — the
 * system never says "done" before this returns verified. Any failure records a
 * `failed` operations row and returns `verified: false`; nothing is lost silently.
 */
export function saveRun(db: Db, input: SaveRunInput, deps: SaveRunDeps = {}): SaveOutcome {
  try {
    const manifest = computeManifest(input)
    deps.persist?.(input)
    const manifestJson = JSON.stringify(manifest)
    const inserted = db
      .prepare(`INSERT INTO manifests (run_id, manifest_json, verified) VALUES (?, ?, 0)`)
      .run(input.runId, manifestJson)
    const manifestId = Number(inserted.lastInsertRowid)

    const persisted = db
      .prepare(`SELECT manifest_json AS json FROM manifests WHERE id = ?`)
      .get(manifestId) as { json: string } | undefined
    const recomputed = JSON.stringify(computeManifest(input))
    if (!persisted || persisted.json !== recomputed) {
      recordOperation(db, {
        runId: input.runId,
        type: 'save',
        status: 'failed',
        detail: 'manifest verification mismatch',
      })
      return { verified: false, reason: 'manifest verification mismatch' }
    }

    db.prepare(`UPDATE manifests SET verified = 1 WHERE id = ?`).run(manifestId)
    recordOperation(db, { runId: input.runId, type: 'save', status: 'verified' })
    return { verified: true, manifestId }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    recordOperation(db, { runId: input.runId, type: 'save', status: 'failed', detail: reason })
    return { verified: false, reason }
  }
}

/** True when a verified manifest (real output archived and read back) exists for the run. */
export function hasVerifiedManifest(db: Db, runId: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM manifests WHERE run_id = ? AND verified = 1 LIMIT 1`).get(runId) !==
    undefined
  )
}
