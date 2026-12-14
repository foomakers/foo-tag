import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type CoalescedProgress,
  type ProgressTarget,
} from '@learnn/collaboration'
import type { SandboxResult } from '@learnn/execution'
import { runIntegrityMigrations, saveRun } from '@learnn/integrity'
import type { Db } from '@learnn/shared'

/** Managed sessions return text. Publish their verified result into the existing thread message. */
export function publishCompletedRun(db: Db) {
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
        saver: { save: async () => saveRun(db, { runId, output: result.output, workspace: [] }) },
        publisher: { publishResult: message => progress.replace(message.text) },
      },
    )
    if (publication.status === 'published')
      await progress.replace(`${final.summary}\n\nRun complete.`)
  }
}
