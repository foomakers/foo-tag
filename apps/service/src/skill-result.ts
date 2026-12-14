import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type ConversationKey,
} from '@learnn/collaboration'
import { runIntegrityMigrations, saveRun } from '@learnn/integrity'
import { confirmedWrites, type SkillRunInvocation } from '@learnn/session'
import { refinementWriter, type SkillTrackers } from './refinement-write.js'
import type { Db } from '@learnn/shared'
import type { SlackPublisher } from '@learnn/slack'

export type { SkillTrackers } from './refinement-write.js'

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db, repo: string) {
  const write = refinementWriter(db, repo)
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)

  return (thread: ConversationKey, publisher: SlackPublisher) =>
    async (
      inv: SkillRunInvocation,
      runId: string,
      output: string,
      trackers: SkillTrackers = {},
    ) => {
      const { summary: proposed, receipt } = await write(inv, runId, output, trackers)
      const writes = confirmedWrites(runId, receipt)
      const summary =
        proposed !== undefined && !writes.length
          ? 'No new issue update confirmed.'
          : (proposed ?? output)
      const result = buildFinalResult({ summary, toolsRead: [], writes })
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
