import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type ConversationKey,
} from '@learnn/collaboration'
import { githubIssueProxy } from '@learnn/connectors'
import { writeRefinedIssue } from '@learnn/execution'
import {
  applyOperationsMigrations,
  OperationsStore,
  runIntegrityMigrations,
  saveRun,
} from '@learnn/integrity'
import { confirmedWrites, refinementProposal, type SkillRunInvocation } from '@learnn/session'
import type { Db } from '@learnn/shared'
import type { SlackPublisher } from '@learnn/slack'

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db, repo: string) {
  applyOperationsMigrations(db)
  const operations = new OperationsStore(db)
  const token = process.env['GITHUB_ISSUES_WRITE_TOKEN']?.trim()
  const writeApi = githubIssueProxy(repo, token)
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)
  return (thread: ConversationKey, publisher: SlackPublisher) =>
    async (
      invocation: SkillRunInvocation,
      runId: string,
      output: string,
      githubTracker?: boolean,
    ) => {
      const proposal = refinementProposal(invocation, output)
      const receipt =
        proposal && githubTracker && proposal.repo === repo && token
          ? await writeRefinedIssue({ operations, writeApi }, { ...proposal, runId }).catch(
              () => undefined,
            )
          : undefined
      const writes = confirmedWrites(runId, receipt)
      const summary =
        proposal && !writes.length
          ? 'No new issue update confirmed.'
          : (proposal?.summary ?? output)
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
