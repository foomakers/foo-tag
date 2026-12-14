import { TRACKER_IDS, parseTrackerId, isTrackerId, type TrackerId } from '@learnn/shared'
import type { Question, RaiseQuestion, SqliteQuestions } from './question.js'

export const TRACKER_ACTION = 'select-tracker'

type TrackerAsk = Omit<RaiseQuestion, 'action' | 'prompt' | 'options'>

/** Ask which tracker to use; buttons are the supported trackers, authorization stays by Slack user id. */
export function raiseTrackerQuestion(questions: SqliteQuestions, ask: TrackerAsk): Question {
  return questions.raise({
    ...ask,
    action: TRACKER_ACTION,
    prompt: 'Which issue tracker should refinements for this repository use?',
    options: [...TRACKER_IDS],
  })
}

export type TrackerAnswer = { kind: 'chosen'; tracker: TrackerId } | { kind: 'reask' }

/** A closed tracker question yields the chosen tracker; any other value is re-asked, never persisted. */
export function trackerAnswer(
  questions: SqliteQuestions,
  q: Question,
  ask: TrackerAsk,
): TrackerAnswer {
  const parsed = q.chosenOption === undefined ? undefined : parseTrackerId(q.chosenOption)
  if (parsed && isTrackerId(parsed)) return { kind: 'chosen', tracker: parsed }
  raiseTrackerQuestion(questions, ask)
  return { kind: 'reask' }
}
