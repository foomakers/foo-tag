import {
  buildFinalResult,
  publishFinalResult,
  type CoalescedProgress,
  type ProgressTarget,
} from '@learnn/collaboration'
import type { SandboxResult } from '@learnn/execution'
import {
  archiveRun,
  createS3ObjectStore,
  type ObjectStore,
  type SaveOutcome,
} from '@learnn/integrity'
import {
  type Db,
  integrityStore,
  runIntegrityMigrations,
  runPublishLedgerMigration,
  SqlitePublishLedger,
} from '@learnn/storage-sqlite'

/** Always an `ObjectStore`: without full `S3_*` env, every write fails so a run is never reported done unarchived. */
export function objectStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ObjectStore {
  const endpoint = env['S3_ENDPOINT']?.trim()
  const bucket = env['S3_BUCKET']?.trim()
  const accessKeyId = env['S3_ACCESS_KEY_ID']?.trim()
  const secretAccessKey = env['S3_SECRET_ACCESS_KEY']?.trim()
  if (endpoint && bucket && accessKeyId && secretAccessKey)
    return createS3ObjectStore({ endpoint, bucket, accessKeyId, secretAccessKey })
  const unconfigured = async (): Promise<never> => {
    throw new Error(
      'object storage is not configured (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY)',
    )
  }
  return { put: unconfigured, get: unconfigured }
}

/** Saver for a run's output: archived in `store`, read back and verified. */
export const archiveOutput =
  (db: Db, store: ObjectStore) =>
  (runId: string, output: string): Promise<SaveOutcome> => {
    runIntegrityMigrations(db)
    return archiveRun(integrityStore(db), { runId, output, workspace: [] }, { store })
  }

/** Managed sessions return text. Publish their verified result into the existing thread message. "Done" requires the archive in `store` to be read back and verified. */
export function publishCompletedRun(db: Db, store: ObjectStore) {
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)
  return async (result: SandboxResult, target: ProgressTarget, progress: CoalescedProgress) => {
    const runId = result.jobId
    const final = buildFinalResult({ summary: result.output, toolsRead: [], writes: [] })
    // The verified edit can remain visible if the ledger write fails.
    const summary = result.output.trim() ? `${final.summary}\n\nProvisional result.` : final.summary
    const publication = await publishFinalResult(
      {
        ...target,
        runId,
        result: { ...final, summary },
        files: [],
      },
      {
        ledger,
        saver: {
          save: async () => {
            const input = { runId, output: result.output, workspace: [] }
            return archiveRun(integrityStore(db), input, { store })
          },
        },
        publisher: { publishResult: message => progress.replace(message.text) },
      },
    )
    if (publication.status === 'published')
      await progress.replace(`${final.summary}\n\nRun complete.`)
  }
}
