import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { recordOperation, resolveOperation, type ObjectStore } from '@learnn/integrity'
import type { IntegrityStore, PatchRecord, PatchRepository, ThreadKey } from '@learnn/shared'
import { isPatchName, type StartJobRequest } from '../sandbox-provider.js'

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
  /** A capture operation may reserve its name before saving. */
  readonly name?: string
}

export const hashOf = (patch: string) => createHash('sha256').update(patch).digest('hex')

/** A run without Connector access still has a service-assigned billing thread. */
export function patchThread({
  requester,
  thread,
  channelId,
}: StartJobRequest): ThreadKey | undefined {
  if (requester && requester.channelId === channelId) {
    const { teamId, threadTs } = requester
    return { teamId, channelId, threadTs }
  }
  const [teamId, channel, threadTs, extra] = thread?.split('/') ?? []
  if (!teamId || channel !== channelId || !threadTs || extra !== undefined) return
  return { teamId, channelId, threadTs }
}

export async function findPatch(
  patches: PatchRepository | undefined,
  { teamId, channelId }: ThreadKey,
  name: string,
) {
  if (!patches || !isPatchName(name)) return
  const record = await patches.get(teamId, channelId, name)
  if (record?.teamId === teamId && record.channelId === channelId && record.name === name)
    return record
  return undefined
}

/** A queued reference grants no access on its own. Re-read and verify before mounting. */
export async function readPatch(
  service: PatchService | undefined,
  { patch, requester, channelId, repo, keep }: StartJobRequest,
): Promise<string | undefined> {
  if (!patch) return
  if (!service || !requester?.userId || requester.channelId !== channelId || keep?.resume)
    throw new Error('Patch unavailable')
  const record = await findPatch(service.patches, requester, patch.name)
  return verifiedPatch(service, record, repo, patch.baseCommit)
}

async function verifiedPatch(
  { now = Date.now, store }: PatchService,
  record: PatchRecord | undefined,
  repo: string,
  baseCommit: string,
) {
  if (
    !record ||
    record.repo !== repo ||
    record.baseCommit !== baseCommit ||
    !/^[0-9a-f]{40}$/.test(baseCommit)
  )
    throw new Error('Patch unavailable')
  if (record.expiresAt <= now()) throw new Error('Patch expired')
  const body = await store.get(record.objectKey)
  if (!body || hashOf(body) !== record.hash) throw new Error('Patch unavailable')
  return body
}

export function newPatchName(repo: string, now: number) {
  const date = new Date(now).toISOString().slice(0, 10).replaceAll('-', '')
  return `${basename(repo)}-${date}-${randomUUID().slice(-12)}`
}

/** Recover a verified archive from its reserved name without capturing it again. */
export async function recoverPatchNotice(
  service: PatchService,
  name: string,
  { thread, repo, commit }: { thread: ThreadKey; repo: string; commit: string },
) {
  const record = await findPatch(service.patches, thread, name)
  if (!record) return
  await verifiedPatch(service, record, repo, commit)
  return { status: 'saved' as const, name: record.name, expiresAt: record.expiresAt }
}

const patchName = (repo: string, now: number, reserved?: string) =>
  reserved ?? newPatchName(repo, now)

/** Publish a name only after reading back and verifying the stored patch. */
export async function savePatch(
  deps: SavePatchDeps,
  { runId, patch, teamId, channelId, repo, baseCommit, name: reservedName }: Input,
): Promise<PatchNotice | { readonly status: 'unchanged' }> {
  if (!patch) return { status: 'unchanged' }
  const { integrity, store, patches, maxBytes, retentionDays } = deps
  let operation: number | undefined
  let outcome: Extract<PatchNotice, { status: 'saved' }>
  try {
    operation = await recordOperation(integrity, { runId, type: 'save_patch', status: 'uncertain' })
    if (Buffer.byteLength(patch) > maxBytes) throw new Error('Patch exceeds size limit')
    const now = deps.now?.() ?? Date.now()
    const name = patchName(repo, now, reservedName)
    const expiresAt = now + retentionDays * 86_400_000
    const objectKey = `patches/${randomUUID()}`
    const hash = hashOf(patch)
    await store.put(objectKey, patch)
    const saved = await store.get(objectKey)
    if (saved === undefined || hashOf(saved) !== hash) throw new Error('Patch verification failed')
    const record = { teamId, channelId, repo, baseCommit, name, expiresAt, objectKey, hash }
    if (!(await patches.create(record)).applied) throw new Error('Patch name in use')
    outcome = { status: 'saved', name, expiresAt }
  } catch {
    // A ledger outage leaves the operation uncertain. Never log workspace or store errors.
    if (operation !== undefined)
      await resolveOperation(integrity, operation, 'failed').catch(() => undefined)
    return { status: 'failed' }
  }
  // Storage and metadata are verified. Retry only the local ledger acknowledgment.
  // If it remains unavailable, leave its operation uncertain, not falsely failed.
  const acknowledge = () => resolveOperation(integrity, operation, 'verified')
  return acknowledge()
    .catch(acknowledge)
    .then(
      () => outcome,
      () => ({ status: 'failed' as const }),
    )
}
