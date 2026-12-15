import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type ConversationKey,
} from '@learnn/collaboration'
import { runIntegrityMigrations, saveRun } from '@learnn/integrity'
import {
  confirmedWrites,
  linearRefinementProposal,
  refinementProposal,
  type RefinementRoute,
  type SkillRunInvocation,
} from '@learnn/session'
import { refinementWriter, type SkillTrackers } from './refinement-write.js'
import type { Db } from '@learnn/shared'
import type { SlackPublisher } from '@learnn/slack'

export type { SkillTrackers } from './refinement-write.js'

function noWrite(route?: RefinementRoute): string {
  if (route?.kind === 'unavailable') return `Issue not updated: ${route.reason}.`
  if (route?.kind === 'hold')
    return 'Issue update held: waiting for the tracker answer in this thread.'
  return 'No new issue update confirmed.'
}

/** Tracker writers to enable: only the one the route selected. */
function trackersFor(route: RefinementRoute | undefined, linearTeam?: string): SkillTrackers {
  if (route?.kind !== 'write') return {}
  return route.tracker === 'github' ? { github: true } : { linear: linearTeam }
}

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db, repo: string) {
  const write = refinementWriter(db, repo)
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)
  const settle = async (
    inv: SkillRunInvocation,
    runId: string,
    output: string,
    route?: RefinementRoute,
    linearTeam?: string,
  ) => {
    const { summary: proposed, receipt } = await write(
      inv,
      runId,
      output,
      trackersFor(route, linearTeam),
    )
    const writes = confirmedWrites(runId, receipt)
    const proposal = refinementProposal(inv, output) ?? linearRefinementProposal(inv, output)
    const summary = proposal && !writes.length ? noWrite(route) : (proposed ?? output)
    return { summary, writes }
  }
  return (thread: ConversationKey, publisher: SlackPublisher) => ({
    publish: async (
      inv: SkillRunInvocation,
      runId: string,
      output: string,
      route?: RefinementRoute,
      linearTeam?: string,
    ) => {
      const { summary, writes } = await settle(inv, runId, output, route, linearTeam)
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
      inv: SkillRunInvocation,
      runId: string,
      output: string,
      route: RefinementRoute,
      linearTeam?: string,
    ) => {
      const { summary } = await settle(inv, runId, output, route, linearTeam)
      await publisher.publishInThread({
        channelId: thread.channelId,
        threadTs: thread.threadTs,
        text: summary,
      })
    },
  })
}
