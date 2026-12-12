import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type ConversationKey,
} from '@learnn/collaboration'
import { observeRefinement, runIntegrityMigrations, saveRun } from '@learnn/integrity'
import { confirmedWrites, type SkillRunInvocation } from '@learnn/session'
import type { Db } from '@learnn/shared'
import type { SlackPublisher } from '@learnn/slack'

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db) {
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)
  return (thread: ConversationKey, publisher: SlackPublisher) =>
    (invocation: SkillRunInvocation) => {
      const confirmed = observeRefinement(db)
      return async (runId: string, output: string) => {
        const writes = confirmedWrites(invocation, output, confirmed)
        const result = buildFinalResult({ summary: output, toolsRead: [], writes })
        await publishFinalResult(
          { ...thread, runId, result, files: [] },
          {
            ledger,
            saver: { save: async () => saveRun(db, { runId, output, workspace: [] }) },
            publisher: { publishResult: reply => publisher.publishInThread(reply) },
          },
        )
      }
    }
}
