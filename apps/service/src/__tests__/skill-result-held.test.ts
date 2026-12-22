import { describe, it, expect } from 'vitest'
import { skillPublication } from '../skill-result.js'
import { openDb, sqlitePorts } from '@learnn/storage-sqlite'

const invocation = {
  channelId: 'C',
  repo: 'o/r',
  skill: 'refine',
  input: '#5',
  grants: { connectors: ['github'], levels: ['write'] },
} as never
const output = JSON.stringify({ summary: 'Refined #5', refinedBody: 'body' })
const thread = { teamId: 'T', channelId: 'C', threadTs: '1.0' }

function setup() {
  const db = openDb(':memory:')
  const posts: string[] = []
  const publisher = {
    publishInThread: async (r: { text: string }) => void posts.push(r.text),
  } as never
  const { publish, late } = skillPublication(sqlitePorts(db), 'o/r')(thread, publisher)
  return { db, posts, publish, late }
}

describe('held refinement (F8)', () => {
  it('hold: run is published and saved now, as held', async () => {
    const { db, posts, publish } = setup()
    await publish(invocation, 'run1', output, { kind: 'hold' })
    expect(posts).toHaveLength(1)
    expect(posts[0]).toContain('held')
    expect(db.prepare('SELECT COUNT(*) c FROM manifests').get()).toMatchObject({ c: 1 })
  })

  it('late: only reports the outcome in the thread, does not republish the run', async () => {
    const { posts, late } = setup()
    await late(invocation, 'run1', output, {
      kind: 'unavailable',
      tracker: 'linear',
      reason: 'Linear is not supported',
    })
    expect(posts).toEqual(['Issue not updated: Linear is not supported.'])
  })
})
