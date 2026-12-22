import { describe, expect, it } from 'vitest'
import { toChannelChange, toChannelMessage } from '../events.js'
import { makeMentionEvent } from '../test-utils/index.js'

describe('toChannelMessage', () => {
  it('strips the mention and drops client-only fields', () => {
    const message = toChannelMessage(
      makeMentionEvent({ text: 'hey <@U_BOT> help', botId: 'B1', subtype: 'bot_message' }),
      'U_BOT',
    )
    expect(message.text).toBe('hey help')
    expect(message).not.toHaveProperty('botId')
    expect(message).not.toHaveProperty('subtype')
    expect(message).toMatchObject({
      teamId: 'T1',
      channelId: 'C_LEARNN_TAG',
      ts: '1700000000.000100',
    })
  })
})

describe('toChannelChange', () => {
  it('strips the mention from new and previous text', () => {
    const change = toChannelChange(
      {
        kind: 'edited',
        teamId: 'T1',
        channelId: 'C1',
        eventId: 'Ev2',
        userId: 'U1',
        messageTs: '1.1',
        text: '<@U_BOT> new',
        previousText: '<@U_BOT> old',
      },
      'U_BOT',
    )
    expect(change.text).toBe('new')
    expect(change.previousText).toBe('old')
  })

  it('leaves absent text absent', () => {
    const change = toChannelChange(
      { kind: 'deleted', teamId: 'T', channelId: 'C', eventId: 'E', userId: 'U', messageTs: '1' },
      'U_BOT',
    )
    expect(change).not.toHaveProperty('text')
  })
})
