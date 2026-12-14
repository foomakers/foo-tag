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
  if (route?.kind === 'unavailable') return `Issue not updated: ${route.reason}.`
  if (route?.kind === 'hold')
    return 'Issue update held: waiting for the tracker answer in this thread.'
  return 'No new issue update confirmed.'
}

interface SettleInput {
  invocation: SkillRunInvocation
  runId: string
  output: string
  route?: RefinementRoute | undefined
}

interface SettleDeps {
  db: Db
  writeApi: ReturnType<typeof githubIssueProxy>
  repo: string
  token: string | undefined
}

async function settleRefinement(
  { db, writeApi, repo, token }: SettleDeps,
  { invocation, runId, output, route }: SettleInput,
) {
  const proposal = refinementProposal(invocation, output)
  const receipt =
    proposal && route?.kind === 'write' && proposal.repo === repo && token
      ? await writeRefinedIssue({ db, writeApi }, { ...proposal, runId }).catch(() => undefined)
      : undefined
  const writes = confirmedWrites(runId, receipt)
  const summary = proposal && !writes.length ? noWrite(route) : (proposal?.summary ?? output)
  return { summary, writes }
}

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db, repo: string) {
  const token = process.env['GITHUB_ISSUES_WRITE_TOKEN']?.trim()
  const writeApi = githubIssueProxy(repo, token)
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)
  const settle = (
    invocation: SkillRunInvocation,
    runId: string,
    output: string,
    route?: RefinementRoute,
  ) => settleRefinement({ db, writeApi, repo, token }, { invocation, runId, output, route })
  return (thread: ConversationKey, publisher: SlackPublisher) => ({
    publish: async (
      invocation: SkillRunInvocation,
      runId: string,
      output: string,
      route?: RefinementRoute,
    ) => {
      const { summary, writes } = await settle(invocation, runId, output, route)
      const result = buildFinalResult({ summary, toolsRead: [], writes })
      await publishFinalResult(
        { ...thread, runId, result, files: [] },
        {
          ledger,
          saver: { save: async () => saveRun(db, { runId, output, workspace: [] }) },
          publisher: { publishResult: reply => publisher.publishInThread(reply) },
        },
      )
    },
    /** The run was already published as held: write and report the outcome in the thread. */
    late: async (
      invocation: SkillRunInvocation,
      runId: string,
      output: string,
      route: RefinementRoute,
    ) => {
      const { summary } = await settle(invocation, runId, output, route)
      await publisher.publishInThread({
        channelId: thread.channelId,
        threadTs: thread.threadTs,
        text: summary,
      })
    },
  })
}
