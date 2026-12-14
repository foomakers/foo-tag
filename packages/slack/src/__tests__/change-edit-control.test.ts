import { describe, it, expect } from 'vitest'
import { normalizeChange } from '../transport.js'

const body = { team_id: 'T1', event_id: 'Ev21' }

describe('real edit stays an edit (control)', () => {
  it('a real text change is still an edit with the prior text', () => {
    const edit = {
      type: 'message',
      subtype: 'message_changed',
      channel: 'C1',
      message: { user: 'U1', text: 'see /pull/2', ts: '1700000001.000000' },
      previous_message: { user: 'U1', text: 'see /pull/1', ts: '1700000001.000000' },
    }
    expect(normalizeChange(edit, body)).toMatchObject({
      kind: 'edited',
      messageTs: '1700000001.000000',
      text: 'see /pull/2',
      previousText: 'see /pull/1',
    })
  })
})
