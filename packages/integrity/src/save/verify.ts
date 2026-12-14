import type { Manifest } from './save-run.js'
import { sha256 } from './save-run.js'
import type { ObjectStore } from './storage.js'

/** Keys under a run-scoped prefix; no PII in paths. */
export const outputKey = (runId: string) => `${runId}/output`
export const fileKey = (runId: string, name: string) => `${runId}/files/${name}`
export const manifestKey = (runId: string) => `${runId}/manifest.json`

/**
 * Read every artifact back from storage and compare presence, size and sha256
 * with the manifest. Returns the failure reason, or `undefined` when all match.
 */
export async function verifyManifest(
  store: ObjectStore,
  runId: string,
  manifest: Manifest,
): Promise<string | undefined> {
  const stored = await store.get(manifestKey(runId))
  if (stored === undefined) return 'manifest missing in storage'
  if (stored !== JSON.stringify(manifest)) return 'stored manifest mismatch'
  const artifacts = [
    { key: outputKey(runId), sha256: manifest.output, size: manifest.outputSize },
    ...manifest.files.map(f => ({ key: fileKey(runId, f.name), sha256: f.sha256, size: f.size })),
  ]
  for (const artifact of artifacts) {
    const body = await store.get(artifact.key)
    if (body === undefined) return `artifact missing: ${artifact.key}`
    if (Buffer.byteLength(body, 'utf8') !== artifact.size)
      return `artifact size mismatch: ${artifact.key}`
    if (sha256(body) !== artifact.sha256) return `artifact checksum mismatch: ${artifact.key}`
  }
  return undefined
}
