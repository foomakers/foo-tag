import { describe, it, expect } from 'vitest'
import {
  raiseTrackerQuestion,
  openTrackerQuestion,
  trackerAnswer,
  trackerRepository,
  TRACKER_ACTION,
} from './tracker-question.js'
import { openDb, SqliteQuestions } from '@learnn/storage-sqlite'

const ask = {
  teamId: 'T',
  channelId: 'C',
  threadTs: '1.0',
  repo: 'org/web',
  jobId: 'j',
  requesterId: 'U1',
  expiresAt: 10_000,
}
const setup = () => new SqliteQuestions(openDb(':memory:'), () => 0)

describe('tracker question', () => {
  it('F-4: concurrent routes share one tracker question', async () => {
    const qs = setup()
    const raised = await Promise.all([raiseTrackerQuestion(qs, ask), raiseTrackerQuestion(qs, ask)])
    expect(new Set(raised.map(r => r.question.id)).size).toBe(1)
  })

  it('offers the supported trackers as buttons', async () => {
    const { question: q } = await raiseTrackerQuestion(setup(), ask)
    expect(q).toMatchObject({
      action: `${TRACKER_ACTION}:org/web`,
      prompt: expect.stringContaining('org/web'),
      options: ['github', 'linear'],
    })
  })

  it('authorized click → chosen tracker; unauthorized is refused', async () => {
    const qs = setup()
    const { question: q } = await raiseTrackerQuestion(qs, ask)
    expect(
      await qs.answer(q.id, { actorId: 'U9', option: 'linear', actionKey: 'a' }, []),
    ).toMatchObject({
      kind: 'refused',
    })
    await qs.answer(q.id, { actorId: 'U1', option: 'linear', actionKey: 'b' }, [])
    expect(await trackerAnswer(qs, (await qs.find(q.id))!, ask)).toEqual({
      kind: 'chosen',
      tracker: 'linear',
    })
  })

  it('unsupported value → re-ask, thread keeps one open question', async () => {
    const qs = setup()
    const { question: q } = await raiseTrackerQuestion(qs, ask)
    expect(
      await trackerAnswer(
        qs,
        { ...(await qs.find(q.id))!, status: 'closed', chosenOption: 'jira' },
        ask,
      ),
    ).toEqual({
      kind: 'reask',
    })
    expect(await qs.find(q.id + 1)).toBeUndefined()
    expect(await qs.find(q.id)).toMatchObject({ status: 'open' })
  })

  it('each repository has its own question in the thread', async () => {
    const qs = setup()
    const { question: q } = await raiseTrackerQuestion(qs, ask)
    const { question: other } = await raiseTrackerQuestion(qs, { ...ask, repo: 'org/api' })
    expect(other.id).not.toBe(q.id)
    expect([q, other].map(trackerRepository)).toEqual(['org/web', 'org/api'])
  })

  it('open question → pending, no duplicate (F3)', async () => {
    const qs = setup()
    const { question: q } = await raiseTrackerQuestion(qs, ask)
    expect(await trackerAnswer(qs, (await qs.find(q.id))!, ask)).toEqual({ kind: 'pending' })
    expect(await qs.find(q.id + 1)).toBeUndefined()
  })

  it('raising again while open reuses the thread question (F3)', async () => {
    const qs = setup()
    const { question: q } = await raiseTrackerQuestion(qs, ask)
    expect((await raiseTrackerQuestion(qs, ask)).question.id).toBe(q.id)
    expect((await openTrackerQuestion(qs, ask))?.id).toBe(q.id)
    expect(await openTrackerQuestion(qs, { ...ask, threadTs: '2.0' })).toBeUndefined()
  })
})
