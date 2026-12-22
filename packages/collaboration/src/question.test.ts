import { isAllowedAnswerer, type RaiseQuestion } from '@learnn/shared'
import { describe, it, expect, beforeEach } from 'vitest'
import { openDb, type Db, SqliteQuestions } from '@learnn/storage-sqlite'

const base: RaiseQuestion = {
  teamId: 'T1',
  channelId: 'C1',
  threadTs: '1.0',
  jobId: 'job-1',
  action: 'pick-repo',
  prompt: 'Which one?',
  options: ['A', 'B'],
  requesterId: 'U_REQ',
  expiresAt: 10_000,
}

describe('isAllowedAnswerer', () => {
  const q = { allowedAnswerers: ['U_REQ'] }
  it('allows requester and admins, refuses others', () => {
    expect(isAllowedAnswerer(q, 'U_REQ', [])).toBe(true)
    expect(isAllowedAnswerer(q, 'U_ADM', ['U_ADM'])).toBe(true)
    expect(isAllowedAnswerer(q, 'U_X', ['U_ADM'])).toBe(false)
  })
  it('falls back to admins alone when the requester is unresolvable', () => {
    const system = { allowedAnswerers: [] as string[] }
    expect(isAllowedAnswerer(system, 'U_ADM', ['U_ADM'])).toBe(true)
    expect(isAllowedAnswerer(system, '', ['U_ADM'])).toBe(false)
  })
  it('never matches by name or text', () => {
    expect(isAllowedAnswerer(q, 'u_req', [])).toBe(false)
  })
})

describe('SqliteQuestions', () => {
  let db: Db
  let now: number
  let store: SqliteQuestions
  beforeEach(() => {
    db = openDb(':memory:')
    now = 1000
    store = new SqliteQuestions(db, () => now)
  })
  const click = (
    id: number,
    actor: string,
    key: string,
    o: { option?: string; admins?: string[] } = {},
  ) => store.answer(id, { actorId: actor, option: o.option ?? 'A', actionKey: key }, o.admins ?? [])

  it('persists a raised question and finds it again after reopening the store', async () => {
    const q = await store.raise(base)
    const again = await new SqliteQuestions(db, () => now).find(q.id)
    expect(again).toMatchObject({ jobId: 'job-1', options: ['A', 'B'], status: 'open' })
    expect(again?.allowedAnswerers).toEqual(['U_REQ'])
  })

  it('stores no allowed answerer for a system-raised question', async () => {
    const system: RaiseQuestion = { ...base }
    delete system.requesterId
    expect((await store.raise(system)).allowedAnswerers).toEqual([])
  })

  it('closes on the first allowed click', async () => {
    const q = await store.raise(base)
    const r = await click(q.id, 'U_REQ', 'k1', { option: 'B' })
    expect(r).toMatchObject({ kind: 'closed', question: { chosenOption: 'B', status: 'closed' } })
    expect(await store.find(q.id)).toMatchObject({ status: 'closed', chosenOption: 'B' })
  })

  it('refuses a non-allowed actor without any state change', async () => {
    const q = await store.raise(base)
    expect((await click(q.id, 'U_X', 'k1')).kind).toBe('refused')
    expect((await store.find(q.id))?.status).toBe('open')
    expect(db.prepare('SELECT COUNT(*) AS n FROM question_answers').get()).toEqual({ n: 0 })
  })

  it('records a later allowed click as a contribution, never re-closing', async () => {
    const q = await store.raise(base)
    await click(q.id, 'U_REQ', 'k1')
    expect((await click(q.id, 'U_ADM', 'k2', { option: 'B', admins: ['U_ADM'] })).kind).toBe(
      'contribution',
    )
    expect((await store.find(q.id))?.chosenOption).toBe('A')
    expect(db.prepare('SELECT COUNT(*) AS n FROM question_answers').get()).toEqual({ n: 2 })
  })

  it('collapses a retried click to one effect', async () => {
    const q = await store.raise(base)
    await click(q.id, 'U_REQ', 'k1')
    expect((await click(q.id, 'U_REQ', 'k1')).kind).toBe('duplicate')
    expect(db.prepare('SELECT COUNT(*) AS n FROM question_answers').get()).toEqual({ n: 1 })
  })

  it('refuses a click on an expired open question', async () => {
    const q = await store.raise(base)
    now = 10_000
    expect((await click(q.id, 'U_REQ', 'k1')).kind).toBe('expired')
    expect((await store.find(q.id))?.status).toBe('open')
    expect(db.prepare('SELECT COUNT(*) AS n FROM question_answers').get()).toEqual({ n: 0 })
  })

  it('treats an unknown question or an option outside the set as stale', async () => {
    const q = await store.raise(base)
    expect((await click(999, 'U_REQ', 'k1')).kind).toBe('unknown')
    expect((await click(q.id, 'U_REQ', 'k1', { option: 'Z' })).kind).toBe('unknown')
  })

  it('lets exactly one of two near-simultaneous first clicks win', async () => {
    const q = await store.raise(base)
    const kinds = (
      await Promise.all([
        click(q.id, 'U_REQ', 'a'),
        click(q.id, 'U_ADM', 'b', { option: 'B', admins: ['U_ADM'] }),
      ])
    ).map(r => r.kind)
    expect(kinds).toEqual(['closed', 'contribution'])
  })

  it('remembers the posted message ts', async () => {
    const q = await store.raise(base)
    await store.setMessageTs(q.id, '5.5')
    expect((await store.find(q.id))?.messageTs).toBe('5.5')
  })
})
