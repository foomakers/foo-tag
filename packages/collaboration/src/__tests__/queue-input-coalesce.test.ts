import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqlitePendingInputs } from '../pending-input.js'
import { ingestThreadMessage, type IngestDeps, type ThreadMessage } from '../queue-input.js'

const msg: ThreadMessage = { channelId: 'C1', threadTs: '1.1', userId: 'U1', text: 'x' }

function setup(activeJobId: IngestDeps['runs']['activeJobId'] = () => 'J1') {
  const pending = new SqlitePendingInputs(openTestDb())
  const notices: Array<{ channelId: string; threadTs: string; text: string }> = []
  const deps: IngestDeps = {
    pending,
    runs: { activeJobId },
    isAuthorized: () => true,
    publisher: { publishInThread: async r => void notices.push(r) },
    botUserId: 'U_BOT',
  }
  return { deps, pending, notices }
}

describe('queued notice coalescing (T-3, PRD §9)', () => {
  it('W-1: three queued messages in one run post exactly one notice and keep all inputs in order', async () => {
    const { deps, pending, notices } = setup()
    for (const text of ['one', 'two', 'three']) {
      expect(await ingestThreadMessage(deps, { ...msg, text })).toBe('queued')
    }
    expect(notices).toHaveLength(1)
    expect(pending.listPending('J1')).toEqual(['one', 'two', 'three'])
  })

  it('W-2: interleaved jobs coalesce per job (J1, J2, J1 → two notices)', async () => {
    const { deps, pending, notices } = setup((_c, t) => (t === '1.1' ? 'J1' : 'J2'))
    await ingestThreadMessage(deps, { ...msg, text: 'a' })
    await ingestThreadMessage(deps, { ...msg, threadTs: '2.2', text: 'b' })
    await ingestThreadMessage(deps, { ...msg, text: 'c' })
    expect(notices.map(n => n.threadTs)).toEqual(['1.1', '2.2'])
    expect(pending.listPending('J1')).toEqual(['a', 'c'])
    expect(pending.listPending('J2')).toEqual(['b'])
  })

  it('W-3: a message queued after the run drained the queue gets a fresh notice (one per run)', async () => {
    const { deps, pending, notices } = setup()
    await ingestThreadMessage(deps, { ...msg, text: 'a' })
    expect(notices).toHaveLength(1)
    expect(pending.takePending('J1')).toEqual(['a'])
    await ingestThreadMessage(deps, { ...msg, text: 'b' })
    expect(notices).toHaveLength(2)
    expect(pending.listPending('J1')).toEqual(['b'])
  })

  it('C-1: the first queued message still gets its notice', async () => {
    const { deps, notices } = setup()
    await ingestThreadMessage(deps, msg)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ channelId: 'C1', threadTs: '1.1' })
    expect(notices[0]?.text).toMatch(/next run/i)
  })

  it('C-2: two different jobs each get their own notice', async () => {
    const { deps, notices } = setup((_c, t) => (t === '1.1' ? 'J1' : 'J2'))
    await ingestThreadMessage(deps, msg)
    await ingestThreadMessage(deps, { ...msg, threadTs: '2.2' })
    expect(notices.map(n => n.threadTs)).toEqual(['1.1', '2.2'])
  })
})
