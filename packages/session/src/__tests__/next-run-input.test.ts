import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { composeNextRunInput } from '../next-run-input.js'
import { openDb, openTestDb, SqliteInputStore, SqlitePendingInputs } from '@learnn/storage-sqlite'

function store() {
  const db = openTestDb()
  return new SqlitePendingInputs(db)
}

describe('composeNextRunInput (AC-3)', () => {
  it('passes queued inputs in order and clears the queue', async () => {
    const pending = store()
    await pending.append('J1', 'a')
    await pending.append('J1', 'b')
    expect(await composeNextRunInput({ pending }, 'J1')).toEqual(['a', 'b'])
    expect(await pending.listPending('J1')).toEqual([])
  })

  it('merges idle inputs after the queued ones, FIFO', async () => {
    const pending = store()
    await pending.append('J1', 'queued')
    expect(await composeNextRunInput({ pending }, 'J1', ['idle1', 'idle2'])).toEqual([
      'queued',
      'idle1',
      'idle2',
    ])
  })

  it('empty queue: run proceeds with no queued inputs', async () => {
    expect(await composeNextRunInput({ pending: store() }, 'J1')).toEqual([])
  })

  it('filters commands already stored by a queued edit before composing model input', async () => {
    const pending = store()
    await pending.append('J1', 'first')
    await pending.append('J1', 'original', { channelId: 'C', messageTs: '1.2' })
    await pending.edit('C', '1.2', 'run refine: unique-arg')
    expect(await composeNextRunInput({ pending }, 'J1', ['last'])).toEqual(['first', 'last'])
  })

  it('protects stored commands for callers without a bot ID', async () => {
    const pending = store()
    for (const text of ['run refine: unique-arg', 'status', 'skills', '// private']) {
      await pending.append('J1', `${text}`)
    }
    await pending.append('J1', 'ask <@U_OTHER> for details')
    expect(await composeNextRunInput({ pending }, 'J1')).toEqual(['ask <@U_OTHER> for details'])
  })

  it('filters stored commands and notes addressed to the configured bot after reopen', async ({
    onTestFinished,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'bulk-edits-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'queue.db')
    const db = openDb(path)
    const inputs = new SqliteInputStore(db)
    const pending = new SqlitePendingInputs(db)
    const botUserId = 'U_CUSTOM'
    const texts = ['run refine: unique-arg', 'STATUS', 'skills', '// private', 'stop', 'question']
    for (const [i, text] of texts.entries()) {
      const key = { teamId: 'T', channelId: 'C', threadTs: '1', messageTs: `1.${i}` }
      const origin = await inputs.register({ ...key, eventId: `E${i}`, text: 'original' })
      if (!origin.isNew) throw new Error('expected a new input')
      await pending.append('J1', 'original', origin)
      await inputs.edit(key, text)
    }
    await pending.append('J1', '<@U_OTHER> status')
    db.close()
    const reopened = openDb(path)
    const deps = { pending: new SqlitePendingInputs(reopened), botUserId }
    expect(await composeNextRunInput(deps, 'J1')).toEqual(['question', '<@U_OTHER> status'])
    expect(await deps.pending.listPending('J1')).toEqual([])
    const delivered = await new SqliteInputStore(reopened).readConversation({
      teamId: 'T',
      channelId: 'C',
      threadTs: '1',
      limit: 10,
      deliveredOnly: true,
    })
    expect(delivered.map(input => input.text)).toEqual(['question'])
    reopened.close()
  })

  it('does not consume another job’s queue, nor consume twice', async () => {
    const pending = store()
    await pending.append('J1', 'a')
    await pending.append('J2', 'b')
    await composeNextRunInput({ pending }, 'J1')
    expect(await composeNextRunInput({ pending }, 'J1')).toEqual([])
    expect(await pending.listPending('J2')).toEqual(['b'])
  })
})
