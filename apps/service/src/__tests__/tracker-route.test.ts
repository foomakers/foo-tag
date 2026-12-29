import { describe, it, expect } from 'vitest'
import { trackerRouting } from '../tracker-route.js'
import { openDb, SqliteQuestions, sqlitePorts } from '@learnn/storage-sqlite'

const thread = {
  teamId: 'T',
  channelId: 'C',
  threadTs: '1.0',
  repo: 'org/web',
  jobId: 'j',
  userId: 'U1',
}
const KB = (tool: string) =>
  `## Project Management\n\n- ${tool} is adopted for project management.\n`

function setup() {
  const db = openDb(':memory:')
  const posts: unknown[] = []
  const trackers = trackerRouting(sqlitePorts(db), () => ({
    postQuestion: async post => (posts.push(post), '9.9'),
    resolveQuestion: async () => undefined,
    postEphemeral: async () => undefined,
  }))
  return { db, posts, trackers }
}

describe('trackerRouting', () => {
  it('declared GitHub → write, no question', async () => {
    const { trackers, posts } = setup()
    expect(await trackers.route(thread, KB('GitHub Projects'))).toEqual({
      kind: 'write',
      tracker: 'github',
    })
    expect(posts).toHaveLength(0)
  })

  it('declared Linear → write', async () => {
    const { trackers } = setup()
    expect(await trackers.route(thread, KB('Linear'))).toEqual({
      kind: 'write',
      tracker: 'linear',
    })
  })

  it('undeclared → one thread question, held; retry does not repeat it', async () => {
    const { trackers, posts } = setup()
    expect(await trackers.route(thread, '')).toEqual({ kind: 'hold' })
    expect(await trackers.route(thread, '')).toEqual({ kind: 'hold' })
    expect(posts).toHaveLength(1)
  })

  it('answer is remembered for the repository: next refinement writes with no question', async () => {
    const { trackers, posts, db } = setup()
    await trackers.route(thread, '')
    const questions = new SqliteQuestions(db)
    await questions.answer(1, { actorId: 'U1', option: 'github', actionKey: 'k' }, [])
    expect(await trackers.answered((await questions.find(1))!)).toBe(true)
    expect(await trackers.route({ ...thread, threadTs: '2.0' }, '')).toEqual({
      kind: 'write',
      tracker: 'github',
    })
    expect(posts).toHaveLength(1)
  })

  it('another repository of the channel asks its own question, never reusing the answer (AC8)', async () => {
    const { trackers, posts, db } = setup()
    await trackers.route(thread, '')
    const other: unknown[] = []
    trackers.hold({ ...thread, repo: 'org/api' }, async r => void other.push(r))
    const questions = new SqliteQuestions(db)
    await questions.answer(1, { actorId: 'U1', option: 'linear', actionKey: 'k' }, [])
    await trackers.answered((await questions.find(1))!)
    expect(await trackers.route({ ...thread, repo: 'org/api' }, '')).toEqual({ kind: 'hold' })
    expect(posts).toHaveLength(2)
    expect(posts[1]).toMatchObject({ prompt: expect.stringContaining('org/api') })
    expect(other).toEqual([])
  })

  it('two repositories of one channel follow their own declarations (AC8)', async () => {
    const { trackers, posts } = setup()
    expect(await trackers.route(thread, KB('Linear'))).toMatchObject({ tracker: 'linear' })
    expect(await trackers.route({ ...thread, repo: 'org/api' }, KB('GitHub'))).toMatchObject({
      tracker: 'github',
    })
    expect(posts).toEqual([])
  })

  it('the configured tracker serves an undeclared repository; a declaration wins over it', async () => {
    const { trackers, posts } = setup()
    expect(await trackers.route(thread, '', { configured: 'linear' })).toMatchObject({
      tracker: 'linear',
    })
    expect(await trackers.route(thread, KB('GitHub'), { configured: 'linear' })).toMatchObject({
      tracker: 'github',
    })
    expect(posts).toEqual([])
  })

  it('an unavailable declaration asks: nothing configured stands in for it (AC8)', async () => {
    const { trackers, posts } = setup()
    const known = { configured: 'linear', fallback: 'github' } as const
    expect(await trackers.route(thread, undefined, known)).toEqual({ kind: 'hold' })
    expect(posts).toHaveLength(1)
  })

  it('failed post: question closed, retry asks again (F7)', async () => {
    const db = openDb(':memory:')
    let fail = true
    const posts: unknown[] = []
    const trackers = trackerRouting(sqlitePorts(db), () => ({
      postQuestion: async post => {
        if (fail) throw new Error('slack down')
        posts.push(post)
        return '9.9'
      },
      resolveQuestion: async () => undefined,
      postEphemeral: async () => undefined,
    }))
    await expect(trackers.route(thread, '')).rejects.toThrow()
    fail = false
    expect(await trackers.route(thread, '')).toEqual({ kind: 'hold' })
    expect(posts).toHaveLength(1)
  })

  it('held write runs when the question is answered (F5)', async () => {
    const { trackers, db } = setup()
    await trackers.route(thread, '')
    const routes: unknown[] = []
    trackers.hold(thread, async r => void routes.push(r))
    const questions = new SqliteQuestions(db)
    await questions.answer(1, { actorId: 'U1', option: 'github', actionKey: 'k' }, [])
    await trackers.answered((await questions.find(1))!)
    await new Promise(r => setTimeout(r, 0))
    expect(routes).toEqual([{ kind: 'write', tracker: 'github' }])
  })
})

describe('held writes (F8)', () => {
  it('a second refinement in the thread does not drop the first held write', async () => {
    const { trackers, db } = setup()
    await trackers.route(thread, '')
    const runs: string[] = []
    trackers.hold(thread, async () => void runs.push('first'))
    trackers.hold(thread, async () => void runs.push('second'))
    const questions = new SqliteQuestions(db)
    await questions.answer(1, { actorId: 'U1', option: 'github', actionKey: 'k' }, [])
    await trackers.answered((await questions.find(1))!)
    await new Promise(r => setTimeout(r, 0))
    expect(runs).toEqual(['first', 'second'])
  })

  it('a rejecting held write never escapes as an unhandled rejection (F9)', async () => {
    const { trackers, db } = setup()
    await trackers.route(thread, '')
    trackers.hold(thread, async () => {
      throw new Error('late and fallback post both failed')
    })
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => void unhandled.push(e)
    process.on('unhandledRejection', onUnhandled)
    try {
      const questions = new SqliteQuestions(db)
      await questions.answer(1, { actorId: 'U1', option: 'github', actionKey: 'k' }, [])
      await trackers.answered((await questions.find(1))!)
      await new Promise(r => setTimeout(r, 10))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })
})
