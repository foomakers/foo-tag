import { TRACKER_IDS, parseTrackerId, isTrackerId, type TrackerId } from '@learnn/shared'
import type { Question, RaiseQuestion, SqliteQuestions } from './question.js'

export const TRACKER_ACTION = 'select-tracker'

type TrackerAsk = Omit<RaiseQuestion, 'action' | 'prompt' | 'options'>

/** The thread's open tracker question, if one is still waiting for an answer. */
export function openTrackerQuestion(
  questions: SqliteQuestions,
  { teamId, channelId, threadTs }: TrackerAsk,
): Question | undefined {
  return questions.findOpen(teamId, channelId, threadTs, TRACKER_ACTION)
}

/** Ask which tracker to use, reusing the thread's open question; buttons are the supported trackers. */
export function raiseTrackerQuestion(questions: SqliteQuestions, ask: TrackerAsk): Question {
  return (
    openTrackerQuestion(questions, ask) ??
    questions.raise({
      ...ask,
      action: TRACKER_ACTION,
      prompt: 'Which issue tracker should refinements for this repository use?',
      options: [...TRACKER_IDS],
    })
  )
}

export type TrackerAnswer =
  | { kind: 'chosen'; tracker: TrackerId }
  | { kind: 'pending' }
  | { kind: 'reask' }

/** A closed tracker question yields the chosen tracker; an open one is still pending; any other value is re-asked, never persisted. */
export function trackerAnswer(
  questions: SqliteQuestions,
  q: Question,
  ask: TrackerAsk,
): TrackerAnswer {
  if (q.status !== 'closed') return { kind: 'pending' }
  const parsed = q.chosenOption === undefined ? undefined : parseTrackerId(q.chosenOption)
  if (parsed && isTrackerId(parsed)) return { kind: 'chosen', tracker: parsed }
  raiseTrackerQuestion(questions, ask)
  return { kind: 'reask' }
}
