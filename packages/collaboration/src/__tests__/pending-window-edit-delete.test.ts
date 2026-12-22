import { describe, it, expect } from 'vitest'
import { ingestThreadMessage, type IngestDeps, type ThreadMessage } from '../queue-input.js'
import { openTestDb, SqlitePendingInputs } from '@learnn/storage-sqlite'

const at = (ts: string, text: string): ThreadMessage => ({
  channelId: 'C1',
  threadTs: '1.1',
  userId: 'U1',
  text,
  ts,
})

function setup() {
  const pending = new SqlitePendingInputs(openTestDb())
  const deps: IngestDeps = {
    pending,
    runs: { activeJobId: () => 'J1' },
    isAuthorized: () => true,
    publisher: { publishInThread: async () => undefined },
    botUserId: 'U_BOT',
  }
  return { pending, deps }
}

describe('pending window: edit/remove of an input queued by ingestThreadMessage (AC-1, AC-3)', () => {
  it('edit replaces the queued text in place; the next run takes the edited text', async () => {
    const { pending, deps } = setup()
    await ingestThreadMessage(deps, at('5.1', 'first'))
    await ingestThreadMessage(deps, at('5.2', 'second'))
    await ingestThreadMessage(deps, at('5.3', 'third'))
    expect(await pending.edit('C1', '5.2', 'second edited')).toBe('replaced')
    expect(await pending.takePending('J1')).toEqual(['first', 'second edited', 'third'])
  })

  it('remove drops the queued input; the next run omits it', async () => {
    const { pending, deps } = setup()
    await ingestThreadMessage(deps, at('5.1', 'first'))
    await ingestThreadMessage(deps, at('5.2', 'second'))
    expect(await pending.remove('C1', '5.1')).toBe('removed')
    expect(await pending.takePending('J1')).toEqual(['second'])
  })

  it('an input already taken by a run is no longer in the window: unknown, untouched', async () => {
    const { pending, deps } = setup()
    await ingestThreadMessage(deps, at('5.1', 'first'))
    expect(await pending.takePending('J1')).toEqual(['first'])
    expect(await pending.edit('C1', '5.1', 'late')).toBe('unknown')
    expect(await pending.remove('C1', '5.1')).toBe('unknown')
    expect(await pending.takePending('J1')).toEqual([])
  })

  it('a message ts from another channel never matches', async () => {
    const { pending, deps } = setup()
    await ingestThreadMessage(deps, at('5.1', 'first'))
    expect(await pending.edit('C2', '5.1', 'x')).toBe('unknown')
    expect(await pending.remove('C2', '5.1')).toBe('unknown')
    expect(await pending.takePending('J1')).toEqual(['first'])
  })
})

describe('control: ingestion without a ts keeps the existing queue behaviour', () => {
  it('queues and takes in order', async () => {
    const { pending, deps } = setup()
    await ingestThreadMessage(deps, { channelId: 'C1', threadTs: '1.1', userId: 'U1', text: 'a' })
    expect(await pending.takePending('J1')).toEqual(['a'])
  })
})
