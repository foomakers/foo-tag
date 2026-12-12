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
  observeRefinement,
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
    (invocation: SkillRunInvocation, githubTracker?: boolean) => {
      const confirmed = observeRefinement(db)
      return async (runId: string, output: string) => {
        const proposal = refinementProposal(invocation, output)
        const permitted = proposal && githubTracker && proposal.repo === repo && token
        if (permitted) await writeRefinedIssue({ operations, writeApi }, proposal)
        const writes = permitted ? confirmedWrites(proposal, confirmed) : []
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
}
