import type { IntegrityStore } from '@learnn/shared'
import { recordOperation, resolveOperation } from './operations.js'
import { computeManifest, type SaveOutcome, type SaveRunInput } from './save-run.js'
import type { ObjectStore } from './storage.js'
import { fileKey, manifestKey, outputKey, verifyManifest } from './verify.js'

/**
 * Archive output + workspace to object storage with a manifest, verify the
 * stored artifacts against it, and only then report `verified: true`.
 * The save is an `uncertain` operation before any external write, so a crash
 * mid-save leaves it reconcilable (never confirmed). Any failure records
 * `checkpoint_failed` and reports not-verified; the caller keeps the workspace.
 */
export async function archiveRun(
  integrity: IntegrityStore,
  input: SaveRunInput,
  deps: { readonly store: ObjectStore },
): Promise<SaveOutcome> {
  const { runId } = input
  const operationId = await recordOperation(integrity, { runId, type: 'save', status: 'uncertain' })
  const fail = async (reason: string): Promise<SaveOutcome> => {
    await resolveOperation(integrity, operationId, 'failed', reason)
    await recordOperation(integrity, {
      runId,
      type: 'checkpoint_failed',
      status: 'failed',
      detail: reason,
    })
    return { verified: false, reason }
  }
  try {
    const manifest = computeManifest(input)
    const { store } = deps
    await store.put(outputKey(runId), input.output)
    for (const file of input.workspace) await store.put(fileKey(runId, file.name), file.content)
    await store.put(manifestKey(runId), JSON.stringify(manifest))
    const reason = await verifyManifest(store, runId, manifest)
    if (reason) return await fail(reason)
    const manifestId = await integrity.insertManifest(runId, JSON.stringify(manifest), true)
    await resolveOperation(integrity, operationId, 'verified')
    return { verified: true, manifestId }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}
