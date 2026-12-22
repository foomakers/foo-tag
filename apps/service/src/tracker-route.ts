import { parseDeclaredTracker } from '@learnn/connectors'
import {
  openTrackerQuestion,
  raiseTrackerQuestion,
  trackerAnswer,
  TRACKER_ACTION,
  type Question,
} from '@learnn/collaboration'
import { resolveTracker, routeRefinement, type RefinementRoute } from '@learnn/session'
import { type QuestionPublisher, type QuestionStore, type StoragePorts } from '@learnn/shared'

const TTL_MS = 24 * 60 * 60 * 1000

export interface TrackerThread {
  teamId: string
  channelId: string
  threadTs: string
  jobId: string
  userId?: string | undefined
}

type Resume = (r: RefinementRoute) => Promise<unknown>
type ThreadKey = { teamId: string; channelId: string; threadTs: string }

/** Refinement writes parked until the thread's tracker question is answered. */
function heldWrites() {
  const held = new Map<string, Resume[]>()
  const key = (t: ThreadKey) => `${t.teamId}/${t.channelId}/${t.threadTs}`
  return {
    hold: (t: ThreadKey, resume: Resume) =>
      void held.set(key(t), [...(held.get(key(t)) ?? []), resume]),
    take: (t: ThreadKey) => {
      const resumes = held.get(key(t)) ?? []
      held.delete(key(t))
      return resumes
    },
  }
}

/** Post the question; a failed post closes it, so the thread is not blocked by a question nobody can see. */
function postTrackerQuestion(
  questions: QuestionStore,
  publisher: QuestionPublisher,
  q: Question,
): Promise<void> {
  return publisher
    .postQuestion({
      channelId: q.channelId,
      threadTs: q.threadTs,
      questionId: q.id,
      prompt: q.prompt,
      options: q.options,
    })
    .then(
      ts => questions.setMessageTs(q.id, ts),
      async e => {
        await questions.close(q.id)
        throw e
      },
    )
}

/** Where a refinement write goes: declared in the repo → channel's remembered answer → a thread question. */
export function trackerRouting(
  { collaboration, connectors }: Pick<StoragePorts, 'collaboration' | 'connectors'>,
  publisher: () => QuestionPublisher,
) {
  const questions = collaboration.questions
  const held = heldWrites()
  const store = connectors.channelTrackers
  const route = async (thread: TrackerThread, adoption: string): Promise<RefinementRoute> => {
    let posted: Promise<unknown> | undefined
    const resolution = await resolveTracker(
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
          posted = (async () => {
            if (await openTrackerQuestion(questions, ask)) return // already waiting for an answer
            const q = await raiseTrackerQuestion(questions, ask)
            await postTrackerQuestion(questions, publisher(), q)
          })()
        },
      },
      { teamId: thread.teamId, channelId: thread.channelId, repoRoot: '' },
    )
    await posted
    return routeRefinement(resolution)
  }
  /** A closed tracker question persists the channel's answer; other questions are not ours. */
  const answered = async (q: Question): Promise<boolean> => {
    if (q.action !== TRACKER_ACTION) return false
    const a = await trackerAnswer(questions, q, { ...q, requesterId: q.allowedAnswerers[0] ?? '' })
    if (a.kind === 'chosen') {
      await store.set(q.teamId, q.channelId, a.tracker)
      // Terminal: a failed late write (and its fallback post) must not become an unhandled rejection.
      for (const resume of held.take(q))
        resume(routeRefinement({ kind: 'remembered', tracker: a.tracker })).catch(() => undefined)
    }
    return true
  }
  return { route, answered, hold: held.hold, questions }
}
