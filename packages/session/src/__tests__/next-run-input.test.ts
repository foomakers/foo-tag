import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { SqliteInputStore, SqlitePendingInputs } from '@learnn/collaboration'
import { openDb } from '@learnn/shared'
import { openTestDb } from '@learnn/shared/test-utils'
import { composeNextRunInput } from '../next-run-input.js'

function store() {
  const db = openTestDb()
  return new SqlitePendingInputs(db)
}

describe('composeNextRunInput (AC-3)', () => {
  it('passes queued inputs in order and clears the queue', () => {
    const pending = store()
    pending.append('J1', 'a')
    pending.append('J1', 'b')
    expect(composeNextRunInput({ pending }, 'J1')).toEqual(['a', 'b'])
    expect(pending.listPending('J1')).toEqual([])
  })

  it('merges idle inputs after the queued ones, FIFO', () => {
    const pending = store()
    pending.append('J1', 'queued')
    expect(composeNextRunInput({ pending }, 'J1', ['idle1', 'idle2'])).toEqual([
      'queued',
      'idle1',
      'idle2',
    ])
  })

  it('empty queue: run proceeds with no queued inputs', () => {
    expect(composeNextRunInput({ pending: store() }, 'J1')).toEqual([])
  })

  it('filters commands already stored by a queued edit before composing model input', () => {
    const pending = store()
    pending.append('J1', 'first')
    pending.append('J1', 'original', { channelId: 'C', messageTs: '1.2' })
    pending.edit('C', '1.2', 'run refine: unique-arg')
    expect(composeNextRunInput({ pending }, 'J1', ['last'])).toEqual(['first', 'last'])
  })

  it('protects stored commands for callers without a bot ID', () => {
    const pending = store()
    for (const text of ['run refine: unique-arg', 'status', 'skills', '// private']) {
      pending.append('J1', `<@U_BOT> ${text}`)
    }
    pending.append('J1', 'ask <@U_OTHER> for details')
    expect(composeNextRunInput({ pending }, 'J1')).toEqual(['ask <@U_OTHER> for details'])
  })

  it('filters stored commands and notes addressed to the configured bot after reopen', ({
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
      const origin = inputs.register({ ...key, eventId: `E${i}`, text: 'original' })
      if (!origin.isNew) throw new Error('expected a new input')
      pending.append('J1', 'original', origin)
      inputs.edit(key, `<@${botUserId}> ${text}`)
    }
    pending.append('J1', '<@U_OTHER> status')
    db.close()
    const reopened = openDb(path)
    const deps = { pending: new SqlitePendingInputs(reopened), botUserId }
    expect(composeNextRunInput(deps, 'J1')).toEqual(['question', '<@U_OTHER> status'])
    expect(deps.pending.listPending('J1')).toEqual([])
    const delivered = new SqliteInputStore(reopened).readConversation({
      teamId: 'T',
      channelId: 'C',
      threadTs: '1',
      limit: 10,
      deliveredOnly: true,
    })
    expect(delivered.map(input => input.text)).toEqual(['<@U_CUSTOM> question'])
    reopened.close()
  })

  it('does not consume another job’s queue, nor consume twice', () => {
    const pending = store()
    pending.append('J1', 'a')
    pending.append('J2', 'b')
    composeNextRunInput({ pending }, 'J1')
    expect(composeNextRunInput({ pending }, 'J1')).toEqual([])
    expect(pending.listPending('J2')).toEqual(['b'])
  })
})
