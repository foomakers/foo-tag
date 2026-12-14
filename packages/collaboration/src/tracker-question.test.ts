import { describe, it, expect } from 'vitest'
import { openDb } from '@learnn/shared'
import { SqliteQuestions } from './question.js'
import { raiseTrackerQuestion, trackerAnswer, TRACKER_ACTION } from './tracker-question.js'

const ask = {
  teamId: 'T',
  channelId: 'C',
  threadTs: '1.0',
  jobId: 'j',
  requesterId: 'U1',
  expiresAt: 10_000,
}
const setup = () => new SqliteQuestions(openDb(':memory:'), () => 0)

describe('tracker question', () => {
  it('offers the supported trackers as buttons', () => {
    const q = raiseTrackerQuestion(setup(), ask)
    expect(q).toMatchObject({ action: TRACKER_ACTION, options: ['github', 'linear'] })
  })

  it('authorized click → chosen tracker; unauthorized is refused', () => {
    const qs = setup()
    const q = raiseTrackerQuestion(qs, ask)
    expect(qs.answer(q.id, { actorId: 'U9', option: 'linear', actionKey: 'a' }, [])).toMatchObject({
      kind: 'refused',
    })
    qs.answer(q.id, { actorId: 'U1', option: 'linear', actionKey: 'b' }, [])
    expect(trackerAnswer(qs, qs.find(q.id)!, ask)).toEqual({ kind: 'chosen', tracker: 'linear' })
  })

  it('unsupported value → re-ask with a fresh question', () => {
    const qs = setup()
    const q = raiseTrackerQuestion(qs, ask)
    expect(trackerAnswer(qs, { ...qs.find(q.id)!, chosenOption: 'jira' }, ask)).toEqual({
      kind: 'reask',
    })
    expect(qs.find(q.id + 1)).toMatchObject({ status: 'open' })
  })
})
