import { describe, it, expect } from 'vitest'
import { detectMention, isFromBotOrSelf, isActionableMention, stripMention } from '../mention.js'
import { makeMentionEvent } from '../test-utils/index.js'

describe('mention detection', () => {
  it('detects a mention of the configured bot user', () => {
    expect(detectMention('hi <@U_BOT> there', 'U_BOT')).toBe(true)
  })

  it('ignores a message without the bot mention (AC-2)', () => {
    expect(detectMention('hello team', 'U_BOT')).toBe(false)
    expect(detectMention('hi <@U_OTHER>', 'U_BOT')).toBe(false)
  })

  it('treats bot and self messages as non-actionable', () => {
    expect(isFromBotOrSelf(makeMentionEvent({ botId: 'B1' }), 'U_BOT')).toBe(true)
    expect(isFromBotOrSelf(makeMentionEvent({ userId: 'U_BOT' }), 'U_BOT')).toBe(true)
    expect(isFromBotOrSelf(makeMentionEvent({ userId: 'U_HUMAN' }), 'U_BOT')).toBe(false)
  })

  it('is actionable only for a human mention of the bot', () => {
    expect(isActionableMention(makeMentionEvent(), 'U_BOT')).toBe(true)
    expect(isActionableMention(makeMentionEvent({ text: 'no mention' }), 'U_BOT')).toBe(false)
    expect(isActionableMention(makeMentionEvent({ botId: 'B1' }), 'U_BOT')).toBe(false)
  })

  it('strips the bot mention to leave the actual request', () => {
    expect(stripMention('hey <@U_BOT> what is pi?', 'U_BOT')).toBe('hey what is pi?')
    expect(stripMention('<@U_BOT>   help  ', 'U_BOT')).toBe('help')
  })
})
