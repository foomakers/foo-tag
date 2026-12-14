import { ChannelTrackerStore, parseDeclaredTracker } from '@learnn/connectors'
import {
  SqliteQuestions,
  openTrackerQuestion,
  raiseTrackerQuestion,
  trackerAnswer,
  TRACKER_ACTION,
  type Question,
} from '@learnn/collaboration'
import { resolveTracker, routeRefinement, type RefinementRoute } from '@learnn/session'
import type { Db } from '@learnn/shared'
import type { QuestionPublisher } from '@learnn/slack'

const TTL_MS = 24 * 60 * 60 * 1000

export interface TrackerThread {
  teamId: string
  channelId: string
  threadTs: string
  jobId: string
  userId?: string | undefined
}

/** Where a refinement write goes: declared in the repo → channel's remembered answer → a thread question. */
export function trackerRouting(db: Db, publisher: () => QuestionPublisher) {
  const questions = new SqliteQuestions(db)
  const store = new ChannelTrackerStore(db)
  const route = async (thread: TrackerThread, adoption: string): Promise<RefinementRoute> => {
    let posted: Promise<unknown> | undefined
    const resolution = resolveTracker(
      {
        readDeclared: () => parseDeclaredTracker(adoption),
        remembered: store,
        ask: ({ teamId, channelId }) => {
          const ask = {
            teamId,
            channelId,
            threadTs: thread.threadTs,
            jobId: thread.jobId,
            ...(thread.userId && { requesterId: thread.userId }),
            expiresAt: Date.now() + TTL_MS,
          }
          if (openTrackerQuestion(questions, ask)) return // already waiting for an answer
          const q = raiseTrackerQuestion(questions, ask)
          posted = publisher()
            .postQuestion({
              channelId,
              threadTs: q.threadTs,
              questionId: q.id,
              prompt: q.prompt,
              options: q.options,
            })
            .then(ts => questions.setMessageTs(q.id, ts))
        },
      },
      { teamId: thread.teamId, channelId: thread.channelId, repoRoot: '' },
    )
    await posted
    return routeRefinement(resolution)
  }
  /** A closed tracker question persists the channel's answer; other questions are not ours. */
  const answered = (q: Question): boolean => {
    if (q.action !== TRACKER_ACTION) return false
    const a = trackerAnswer(questions, q, { ...q, requesterId: q.allowedAnswerers[0] ?? '' })
    if (a.kind === 'chosen') store.set(q.teamId, q.channelId, a.tracker)
    return true
  }
  return { route, answered, questions }
}
