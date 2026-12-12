import { describe, it, expect } from 'vitest'
import { SqlitePendingInputs } from '@learnn/collaboration'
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

  it('does not consume another job’s queue, nor consume twice', () => {
    const pending = store()
    pending.append('J1', 'a')
    pending.append('J2', 'b')
    composeNextRunInput({ pending }, 'J1')
    expect(composeNextRunInput({ pending }, 'J1')).toEqual([])
    expect(pending.listPending('J2')).toEqual(['b'])
  })
})
