import { describe, it, expect } from 'vitest'
import { ingestThreadMessage, type IngestDeps, type ThreadMessage } from '../queue-input.js'
import { openTestDb, SqlitePendingInputs } from '@learnn/storage-sqlite'

const msg: ThreadMessage = { channelId: 'C1', threadTs: '1.1', userId: 'U1', text: 'also do X' }

function setup(over: Partial<IngestDeps> = {}) {
  const db = openTestDb()
  const pending = new SqlitePendingInputs(db)
  const notices: Array<{ channelId: string; threadTs: string; text: string }> = []
  const deps: IngestDeps = {
    pending,
    runs: { activeJobId: () => 'J1' },
    isAuthorized: () => true,
    publisher: { publishInThread: async r => void notices.push(r) },
    botUserId: 'U_BOT',
    ...over,
  }
  return { deps, pending, notices, db }
}

describe('ingestThreadMessage', () => {
  it('AC-1: queues during an active run and does not deliver it', async () => {
    const { deps, pending } = setup()
    expect(await ingestThreadMessage(deps, msg)).toBe('queued')
    expect(await pending.listPending('J1')).toEqual(['also do X'])
  })

  it('F-2: appends in the same tick the run is seen active', async () => {
    let active = true
    let appendedWhileActive = false
    const { deps, pending } = setup({
      runs: {
        activeJobId: () => {
          queueMicrotask(() => (active = false))
          return 'J1'
        },
      },
    })
    const append = pending.append.bind(pending)
    pending.append = (...args) => {
      appendedWhileActive = active
      return append(...args)
    }
    await ingestThreadMessage(deps, msg)
    expect(appendedWhileActive).toBe(true)
  })

  it('F-2: concurrent replies are announced once', async () => {
    const { deps, notices } = setup()
    await Promise.all([ingestThreadMessage(deps, msg), ingestThreadMessage(deps, msg)])
    expect(notices).toHaveLength(1)
  })

  it('AC-2: tells the user it is queued for the next run', async () => {
    const { deps, notices } = setup()
    await ingestThreadMessage(deps, msg)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ channelId: 'C1', threadTs: '1.1' })
    expect(notices[0]?.text).toMatch(/next run/i)
  })

  it('AC-4: idle path is direct — nothing queued, no notice', async () => {
    const { deps, pending, notices } = setup({ runs: { activeJobId: () => undefined } })
    expect(await ingestThreadMessage(deps, msg)).toBe('direct')
    expect(await pending.listPending('J1')).toEqual([])
    expect(notices).toEqual([])
  })

  it('AC-5: a // note is not queued as input', async () => {
    const { deps, pending, notices } = setup()
    expect(await ingestThreadMessage(deps, { ...msg, text: '// fyi' })).toBe('ignored')
    expect(await pending.listPending('J1')).toEqual([])
    expect(notices).toEqual([])
  })

  it.each(['status', 'stop', 'resume', 'skills', 'run triage: x', 'stop'])(
    'control command %j is not queued as model input',
    async text => {
      const { deps, pending } = setup()
      expect(await ingestThreadMessage(deps, { ...msg, text })).toBe('ignored')
      expect(await pending.listPending('J1')).toEqual([])
    },
  )

  it('unauthorized users never queue', async () => {
    const { deps, pending, notices } = setup({ isAuthorized: () => false })
    expect(await ingestThreadMessage(deps, msg)).toBe('ignored')
    expect(await pending.listPending('J1')).toEqual([])
    expect(notices).toEqual([])
  })

  it('multiple messages in one run keep their order', async () => {
    const { deps, pending } = setup()
    for (const t of ['one', 'two', 'three']) await ingestThreadMessage(deps, { ...msg, text: t })
    expect(await pending.listPending('J1')).toEqual(['one', 'two', 'three'])
  })

  it('queues under the job of the thread, not another job', async () => {
    const { deps, pending } = setup({
      runs: { activeJobId: (_c, t) => (t === '1.1' ? 'J1' : 'J2') },
    })
    await ingestThreadMessage(deps, { ...msg, threadTs: '9.9' })
    expect(await pending.listPending('J2')).toEqual(['also do X'])
    expect(await pending.listPending('J1')).toEqual([])
  })
})
