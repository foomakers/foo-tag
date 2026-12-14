import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type ConversationKey,
} from '@learnn/collaboration'
import { githubIssueProxy } from '@learnn/connectors'
import { writeRefinedIssue } from '@learnn/execution'
import { runIntegrityMigrations, saveRun } from '@learnn/integrity'
import {
  confirmedWrites,
  refinementProposal,
  type RefinementRoute,
  type SkillRunInvocation,
} from '@learnn/session'
import type { Db } from '@learnn/shared'
import type { SlackPublisher } from '@learnn/slack'

function noWrite(route?: RefinementRoute): string {
  if (route?.kind === 'hold')
    return 'Which issue tracker should this repository use? Answer the question above, then run the refinement again.'
  if (route?.kind === 'unavailable') return `Issue not updated: ${route.reason}.`
  return 'No new issue update confirmed.'
}

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db, repo: string) {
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
      route?: RefinementRoute,
    ) => {
      const proposal = refinementProposal(invocation, output)
      const receipt =
        proposal && route?.kind === 'write' && proposal.repo === repo && token
          ? await writeRefinedIssue({ db, writeApi }, { ...proposal, runId }).catch(() => undefined)
          : undefined
      const writes = confirmedWrites(runId, receipt)
      const summary = proposal && !writes.length ? noWrite(route) : (proposal?.summary ?? output)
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
