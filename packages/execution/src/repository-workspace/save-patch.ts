import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { recordOperation, resolveOperation, type ObjectStore } from '@learnn/integrity'
import type { IntegrityStore, PatchRecord, PatchRepository, ThreadKey } from '@learnn/shared'

export interface SavePatchDeps {
  readonly integrity: IntegrityStore
  readonly patches: PatchRepository
  readonly store: ObjectStore
  readonly retentionDays: number
  readonly maxBytes: number
  readonly now?: () => number
}

export type PatchNotice =
  | { readonly status: 'saved'; readonly name: string; readonly expiresAt: number }
  | { readonly status: 'failed' }

export interface PatchService extends SavePatchDeps {
  report(thread: ThreadKey, outcome: PatchNotice): Promise<void>
}

type Input = Pick<PatchRecord, 'teamId' | 'channelId' | 'repo' | 'baseCommit'> & {
  readonly runId: string
  readonly patch: string | null
}

const hashOf = (patch: string) => createHash('sha256').update(patch).digest('hex')

/** Publish a name only after reading back and verifying the stored patch. */
export async function savePatch(
  deps: SavePatchDeps,
  { runId, patch, teamId, channelId, repo, baseCommit }: Input,
): Promise<PatchNotice | { readonly status: 'unchanged' }> {
  if (!patch) return { status: 'unchanged' }
  const { integrity, store, patches, maxBytes, retentionDays } = deps
  let operation: number | undefined
  try {
    operation = await recordOperation(integrity, { runId, type: 'save_patch', status: 'uncertain' })
    if (Buffer.byteLength(patch) > maxBytes) throw new Error('Patch exceeds size limit')
    const now = deps.now?.() ?? Date.now()
    const date = new Date(now).toISOString().slice(0, 10).replaceAll('-', '')
    const name = `${basename(repo)}-${date}-${randomUUID().slice(-12)}`
    const expiresAt = now + retentionDays * 86_400_000
    const objectKey = `patches/${randomUUID()}`
    const hash = hashOf(patch)
    await store.put(objectKey, patch)
    const saved = await store.get(objectKey)
    if (saved === undefined || hashOf(saved) !== hash) throw new Error('Patch verification failed')
    const record = { teamId, channelId, repo, baseCommit, name, expiresAt, objectKey, hash }
    if (!(await patches.create(record)).applied) throw new Error('Patch name in use')
    await resolveOperation(integrity, operation, 'verified')
    return { status: 'saved', name, expiresAt }
  } catch {
    // A ledger outage leaves the operation uncertain. Never log workspace or store errors.
    if (operation !== undefined)
      await resolveOperation(integrity, operation, 'failed').catch(() => undefined)
    return { status: 'failed' }
  }
}
