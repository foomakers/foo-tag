import { recordOperation, resolveOperation } from './operations.js'
import { computeManifest, type SaveOutcome, type SaveRunInput } from './save-run.js'
import type { ObjectStore } from './storage.js'
import { fileKey, manifestKey, outputKey, verifyManifest } from './verify.js'
import { type Db } from '@learnn/storage-sqlite'

/**
 * Archive output + workspace to object storage with a manifest, verify the
 * stored artifacts against it, and only then report `verified: true`.
 * The save is an `uncertain` operation before any external write, so a crash
 * mid-save leaves it reconcilable (never confirmed). Any failure records
 * `checkpoint_failed` and reports not-verified; the caller keeps the workspace.
 */
export async function archiveRun(
  db: Db,
  input: SaveRunInput,
  deps: { readonly store: ObjectStore },
): Promise<SaveOutcome> {
  const { runId } = input
  const operationId = recordOperation(db, { runId, type: 'save', status: 'uncertain' })
  const fail = (reason: string): SaveOutcome => {
    resolveOperation(db, operationId, 'failed', reason)
    recordOperation(db, { runId, type: 'checkpoint_failed', status: 'failed', detail: reason })
    return { verified: false, reason }
  }
  try {
    const manifest = computeManifest(input)
    const { store } = deps
    await store.put(outputKey(runId), input.output)
    for (const file of input.workspace) await store.put(fileKey(runId, file.name), file.content)
    await store.put(manifestKey(runId), JSON.stringify(manifest))
    const reason = await verifyManifest(store, runId, manifest)
    if (reason) return fail(reason)
    const inserted = db
      .prepare(`INSERT INTO manifests (run_id, manifest_json, verified) VALUES (?, ?, 1)`)
      .run(runId, JSON.stringify(manifest))
    resolveOperation(db, operationId, 'verified')
    return { verified: true, manifestId: Number(inserted.lastInsertRowid) }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}
