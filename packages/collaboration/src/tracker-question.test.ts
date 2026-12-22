import { describe, it, expect } from 'vitest'
import { SqliteQuestions } from './question.js'
import {
  raiseTrackerQuestion,
  openTrackerQuestion,
  trackerAnswer,
  TRACKER_ACTION,
} from './tracker-question.js'
import { openDb } from '@learnn/storage-sqlite'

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

  it('unsupported value → re-ask, thread keeps one open question', () => {
    const qs = setup()
    const q = raiseTrackerQuestion(qs, ask)
    expect(
      trackerAnswer(qs, { ...qs.find(q.id)!, status: 'closed', chosenOption: 'jira' }, ask),
    ).toEqual({
      kind: 'reask',
    })
    expect(qs.find(q.id + 1)).toBeUndefined()
    expect(qs.find(q.id)).toMatchObject({ status: 'open' })
  })

  it('open question → pending, no duplicate (F3)', () => {
    const qs = setup()
    const q = raiseTrackerQuestion(qs, ask)
    expect(trackerAnswer(qs, qs.find(q.id)!, ask)).toEqual({ kind: 'pending' })
    expect(qs.find(q.id + 1)).toBeUndefined()
  })

  it('raising again while open reuses the thread question (F3)', () => {
    const qs = setup()
    const q = raiseTrackerQuestion(qs, ask)
    expect(raiseTrackerQuestion(qs, ask).id).toBe(q.id)
    expect(openTrackerQuestion(qs, ask)?.id).toBe(q.id)
    expect(openTrackerQuestion(qs, { ...ask, threadTs: '2.0' })).toBeUndefined()
  })
})
