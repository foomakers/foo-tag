import {
  buildFinalResult,
  publishFinalResult,
  runPublishLedgerMigration,
  SqlitePublishLedger,
  type ConversationKey,
} from '@learnn/collaboration'
import { saveRun } from '@learnn/integrity'
import {
  confirmedWrites,
  linearRefinementProposal,
  refinementProposal,
  type RefinementRoute,
  type SkillRunInvocation,
} from '@learnn/session'
import { refinementWriter, type SkillTrackers } from './refinement-write.js'
import { type ConversationPublisher } from '@learnn/shared'
import { type Db, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

export type { SkillTrackers } from './refinement-write.js'

function noWrite(route?: RefinementRoute): string {
  if (route?.kind === 'unavailable') return `Issue not updated: ${route.reason}.`
  if (route?.kind === 'hold')
    return 'Issue update held: waiting for the tracker answer in this thread.'
  return 'No new issue update confirmed.'
}

/** Tracker writers to enable: only the one the route selected. */
function trackersFor(route: RefinementRoute | undefined): SkillTrackers {
  if (route?.kind !== 'write') return {}
  return route.tracker === 'github' ? { github: true } : { linear: route.team }
}

async function settleRefinement(
  write: ReturnType<typeof refinementWriter>,
  { inv, runId, output }: { inv: SkillRunInvocation; runId: string; output: string },
  route?: RefinementRoute,
) {
  const { summary: proposed, receipt } = await write(inv, runId, output, trackersFor(route))
  const writes = confirmedWrites(runId, receipt)
  const proposal = refinementProposal(inv, output) ?? linearRefinementProposal(inv, output)
  const summary = proposal && !writes.length ? noWrite(route) : (proposed ?? output)
  return { summary, writes }
}

/** Bind the writer's confirmation and verified save to the original Slack workspace and thread. */
export function skillPublication(db: Db, repo: string) {
  const write = refinementWriter(db, repo)
  runIntegrityMigrations(db)
  runPublishLedgerMigration(db)
  const ledger = new SqlitePublishLedger(db)
  return (thread: ConversationKey, publisher: ConversationPublisher) => ({
    publish: async (
      inv: SkillRunInvocation,
      runId: string,
      output: string,
      route?: RefinementRoute,
    ) => {
      const { summary, writes } = await settleRefinement(write, { inv, runId, output }, route)
      const result = buildFinalResult({ summary, toolsRead: [], writes })
      await publishFinalResult(
        { ...thread, runId, result, files: [] },
        {
          ledger,
          saver: {
            save: async () => saveRun(integrityStore(db), { runId, output, workspace: [] }),
          },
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
    ) => {
      const { summary } = await settleRefinement(write, { inv, runId, output }, route)
      await publisher.publishInThread({
        channelId: thread.channelId,
        threadTs: thread.threadTs,
        text: summary,
      })
    },
  })
}
