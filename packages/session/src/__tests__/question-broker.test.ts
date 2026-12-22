import { describe, it, expect, beforeEach } from 'vitest'
import { SqliteQuestions, type Question } from '@learnn/collaboration'
import { FakeQuestionPublisher } from '@learnn/slack/test-utils'
import { normalizeBlockAction, receiveBlockAction } from '@learnn/slack'
import { QuestionBroker } from '../question-broker.js'
import { openDb } from '@learnn/storage-sqlite'

const raise = {
  teamId: 'T1',
  channelId: 'C1',
  threadTs: '1.0',
  jobId: 'job-1',
  action: 'pick',
  prompt: 'Which?',
  options: ['A', 'B'],
  requesterId: 'U_REQ',
}

function body(user: string, ts: string, questionId: number, option: string) {
  return {
    team: { id: 'T1' },
    user: { id: user },
    channel: { id: 'C1' },
    container: { message_ts: 'q-1' },
    actions: [{ action_id: `question:${questionId}:0`, value: option, action_ts: ts }],
  }
}

describe('QuestionBroker', () => {
  let db: ReturnType<typeof openDb>
  let now: number
  let slack: FakeQuestionPublisher
  let handedBack: Question[]
  const make = () =>
    new QuestionBroker({
      questions: new SqliteQuestions(db, () => now),
      publisher: slack,
      admins: () => ['U_ADM'],
      handBack: q => void handedBack.push(q),
      now: () => now,
      ttlMs: 1000,
    })
  const click = async (
    broker: QuestionBroker,
    user: string,
    ts: string,
    [id, option = 'A']: [number, string?],
  ) => {
    const action = normalizeBlockAction(body(user, ts, id, option))!
    await receiveBlockAction(broker, action, async () => {})
  }

  beforeEach(() => {
    db = openDb(':memory:')
    now = 100
    slack = new FakeQuestionPublisher()
    handedBack = []
  })

  it('persists, posts buttons and remembers the message ts (AC-1)', async () => {
    const broker = make()
    const q = await broker.raise(raise)
    expect(slack.posts[0]).toMatchObject({ questionId: q.id, options: ['A', 'B'], threadTs: '1.0' })
    expect(new SqliteQuestions(db).find(q.id)).toMatchObject({ messageTs: 'q-1', expiresAt: 1100 })
  })

  it('closes on an allowed click, updates the message and hands the option back (AC-2, AC-6)', async () => {
    const broker = make()
    const q = await broker.raise(raise)
    await click(broker, 'U_REQ', '9.1', [q.id, 'B'])
    expect(slack.resolved).toEqual([{ messageTs: 'q-1', chosen: 'B' }])
    expect(handedBack).toHaveLength(1)
    expect(handedBack[0]).toMatchObject({ jobId: 'job-1', chosenOption: 'B' })
  })

  it('refuses a non-allowed actor ephemerally with no state change (AC-3)', async () => {
    const broker = make()
    const q = await broker.raise(raise)
    await click(broker, 'U_X', '9.1', [q.id])
    expect(slack.ephemerals).toHaveLength(1)
    expect(slack.ephemerals[0]).toMatchObject({ userId: 'U_X' })
    expect(handedBack).toHaveLength(0)
    expect(new SqliteQuestions(db).find(q.id)?.status).toBe('open')
  })

  it('records a later allowed click as a contribution without a second hand-back (AC-4)', async () => {
    const broker = make()
    const q = await broker.raise(raise)
    await click(broker, 'U_REQ', '9.1', [q.id, 'A'])
    await click(broker, 'U_ADM', '9.2', [q.id, 'B'])
    expect(handedBack).toHaveLength(1)
    expect(new SqliteQuestions(db).find(q.id)?.chosenOption).toBe('A')
  })

  it('collapses a retried click to one hand-back', async () => {
    const broker = make()
    const q = await broker.raise(raise)
    await click(broker, 'U_REQ', '9.1', [q.id])
    await click(broker, 'U_REQ', '9.1', [q.id])
    expect(handedBack).toHaveLength(1)
    expect(slack.resolved).toHaveLength(1)
  })

  it('resolves from the persisted binding with a fresh broker after a restart (AC-5)', async () => {
    const q = await make().raise(raise)
    await click(make(), 'U_REQ', '9.1', [q.id])
    expect(handedBack).toHaveLength(1)
  })

  it('refuses an expired question with a notice and no close', async () => {
    const broker = make()
    const q = await broker.raise(raise)
    now = 5000
    await click(broker, 'U_REQ', '9.1', [q.id])
    expect(slack.ephemerals).toHaveLength(1)
    expect(handedBack).toHaveLength(0)
  })

  it('answers a stale or unknown button with a graceful notice', async () => {
    const broker = make()
    await click(broker, 'U_REQ', '9.1', [404])
    expect(slack.ephemerals).toHaveLength(1)
    expect(handedBack).toHaveLength(0)
  })
})
