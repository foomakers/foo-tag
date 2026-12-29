import { TRACKER_IDS, parseTrackerId, isTrackerId, type TrackerId } from '@learnn/shared'
import type { Question, QuestionStore, RaiseQuestion } from '@learnn/shared'

export const TRACKER_ACTION = 'select-tracker'

type TrackerAsk = Omit<RaiseQuestion, 'action' | 'prompt' | 'options'> & { repo: string }

const actionFor = (repo: string) => `${TRACKER_ACTION}:${repo}`

export const isTrackerQuestion = ({ action }: Pick<Question, 'action'>): boolean =>
  action.split(':')[0] === TRACKER_ACTION

/** The repository the question is about; undefined for one raised before questions named it. */
export const trackerRepository = ({ action }: Pick<Question, 'action'>): string | undefined =>
  action.split(':')[1]

/** The thread's open tracker question for the repository, if one is still waiting for an answer. */
export function openTrackerQuestion(
  questions: QuestionStore,
  { teamId, channelId, threadTs, repo }: TrackerAsk,
): Promise<Question | undefined> {
  return questions.findOpen(teamId, channelId, threadTs, actionFor(repo))
}

/** Ask which tracker to use, reusing the thread's open question; buttons are the supported trackers. */
export function raiseTrackerQuestion(
  questions: QuestionStore,
  { repo, ...ask }: TrackerAsk,
): Promise<{ question: Question; created: boolean }> {
  return questions.raiseIfNoneOpen({
    ...ask,
    action: actionFor(repo),
    prompt: `Which issue tracker does \`${repo}\` use?`,
    options: [...TRACKER_IDS],
  })
}

export type TrackerAnswer =
  | { kind: 'chosen'; tracker: TrackerId }
  | { kind: 'pending' }
  | { kind: 'reask' }

/** A closed tracker question yields the chosen tracker; an open one is still pending; any other value is re-asked, never persisted. */
export async function trackerAnswer(
  questions: QuestionStore,
  q: Question,
  ask: TrackerAsk,
): Promise<TrackerAnswer> {
  if (q.status !== 'closed') return { kind: 'pending' }
  const parsed = q.chosenOption === undefined ? undefined : parseTrackerId(q.chosenOption)
  if (parsed && isTrackerId(parsed)) return { kind: 'chosen', tracker: parsed }
  await raiseTrackerQuestion(questions, ask)
  return { kind: 'reask' }
}
