import { parseDeclaredTracker } from '@learnn/connectors'
import {
  raiseTrackerQuestion,
  isTrackerQuestion,
  trackerAnswer,
  trackerRepository,
  type Question,
} from '@learnn/collaboration'
import {
  resolveTracker,
  routeRefinement,
  type RefinementRoute,
  type TrackerResolverDeps,
} from '@learnn/session'
import {
  type QuestionPublisher,
  type QuestionStore,
  type StoragePorts,
  type TrackerId,
} from '@learnn/shared'

const TTL_MS = 24 * 60 * 60 * 1000

export interface TrackerThread {
  teamId: string
  channelId: string
  threadTs: string
  /** The thread's repository: a tracker is resolved, asked and remembered per repository. */
  repo: string
  jobId: string
  userId?: string | undefined
}

type Resume = (r: RefinementRoute) => Promise<unknown>
type HeldKey = Pick<TrackerThread, 'teamId' | 'channelId' | 'threadTs' | 'repo'>

/** Operations parked until the thread's tracker question is answered. */
function heldWrites() {
  const held = new Map<string, Resume[]>()
  const key = (t: HeldKey) => JSON.stringify([t.teamId, t.channelId, t.threadTs, t.repo])
  return {
    hold: (t: HeldKey, resume: Resume) =>
      void held.set(key(t), [...(held.get(key(t)) ?? []), resume]),
    take: (t: HeldKey) => {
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

async function askTracker(
  questions: QuestionStore,
  publisher: () => QuestionPublisher,
  { userId, ...thread }: TrackerThread,
): Promise<void> {
  const { question, created } = await raiseTrackerQuestion(questions, {
    ...thread,
    ...(userId && { requesterId: userId }),
    expiresAt: Date.now() + TTL_MS,
  })
  // Otherwise it is already waiting for an answer.
  if (created) await postTrackerQuestion(questions, publisher(), question)
}

/**
 * Where an operation on the thread's repository goes: its declaration → its configured tracker →
 * its remembered answer → a thread question.
 */
export function trackerRouting(
  { collaboration, connectors }: Pick<StoragePorts, 'collaboration' | 'connectors'>,
  publisher: () => QuestionPublisher,
  /** Told of a saved answer nothing was waiting for in this process. */
  saved?: (q: Question, repo: string, tracker: TrackerId) => Promise<void>,
) {
  const questions = collaboration.questions
  const held = heldWrites()
  const store = connectors.channelTrackers
  const route = async (
    thread: TrackerThread,
    /** Undefined when it could not be read: only a remembered or a new answer decides. */
    adoption: string | undefined,
    known: Pick<TrackerResolverDeps, 'configured' | 'fallback'> = {},
  ): Promise<RefinementRoute> => {
    let posted: Promise<unknown> | undefined
    const { teamId, channelId, repo } = thread
    const resolution = await resolveTracker(
      {
        readDeclared: () =>
          adoption === undefined ? 'unreadable' : parseDeclaredTracker(adoption),
        ...(adoption !== undefined && known),
        remembered: store,
        ask: () => (posted = askTracker(questions, publisher, thread)),
      },
      { teamId, channelId, repo, repoRoot: '' },
    )
    await posted
    return routeRefinement(resolution)
  }
  /** A closed tracker question persists the repository's answer; other questions are not ours. */
  const answered = async (q: Question): Promise<boolean> => {
    if (!isTrackerQuestion(q)) return false
    const repo = trackerRepository(q)
    // Asked before questions named their repository: the answer cannot be attributed.
    if (!repo) return true
    const ask = { ...q, repo, requesterId: q.allowedAnswerers[0] ?? '' }
    const a = await trackerAnswer(questions, q, ask)
    if (a.kind === 'chosen') {
      await store.set(q.teamId, q.channelId, repo, a.tracker)
      // Terminal: a failed late write (and its fallback post) must not become an unhandled rejection.
      const resumes = held.take({ ...q, repo })
      if (!resumes.length) await saved?.(q, repo, a.tracker)
      for (const resume of resumes)
        resume(routeRefinement({ kind: 'remembered', tracker: a.tracker })).catch(() => undefined)
    }
    return true
  }
  return { route, answered, hold: held.hold, questions }
}
