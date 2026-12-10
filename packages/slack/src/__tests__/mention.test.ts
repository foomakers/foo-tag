import { describe, it, expect } from 'vitest'
import {
  detectMention,
  isFromBotOrSelf,
  isActionableMention,
  isNote,
  stripMention,
} from '../mention.js'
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

  it('treats subtype bot_message as a bot source, even without bot_id (AC-1)', () => {
    expect(isFromBotOrSelf(makeMentionEvent({ subtype: 'bot_message' }), 'U_BOT')).toBe(true)
  })

  it('is actionable only for a human mention of the bot', () => {
    expect(isActionableMention(makeMentionEvent(), 'U_BOT')).toBe(true)
    expect(isActionableMention(makeMentionEvent({ text: 'no mention' }), 'U_BOT')).toBe(false)
    expect(isActionableMention(makeMentionEvent({ botId: 'B1' }), 'U_BOT')).toBe(false)
  })

  it('is not actionable for a bot_message-subtype mention with no bot_id (AC-1)', () => {
    expect(isActionableMention(makeMentionEvent({ subtype: 'bot_message' }), 'U_BOT')).toBe(false)
  })

  it('stays actionable for a plain human mention carrying no subtype (AC-3)', () => {
    expect(isActionableMention(makeMentionEvent(), 'U_BOT')).toBe(true)
  })

  it('strips the bot mention to leave the actual request', () => {
    expect(stripMention('hey <@U_BOT> what is pi?', 'U_BOT')).toBe('hey what is pi?')
    expect(stripMention('<@U_BOT>   help  ', 'U_BOT')).toBe('help')
  })

  it('detects a note on the stripped, trimmed text (AC-1, AC-2, AC-4)', () => {
    expect(isNote('// just us', 'U_BOT')).toBe(true)
    expect(isNote('<@U_BOT> // just us', 'U_BOT')).toBe(true)
    expect(isNote('   //', 'U_BOT')).toBe(true)
    expect(isNote('// ', 'U_BOT')).toBe(true)
    expect(isNote('<@U_BOT>   //   ', 'U_BOT')).toBe(true)
  })

  it('does not treat mid-text // or a normal mention as a note (AC-3)', () => {
    expect(isNote('<@U_BOT> see http://x // y', 'U_BOT')).toBe(false)
    expect(isNote('<@U_BOT> what is pi?', 'U_BOT')).toBe(false)
  })

  it('is not actionable for a // note, with or without the bot mention (AC-1, AC-2, AC-4)', () => {
    expect(isActionableMention(makeMentionEvent({ text: '<@U_BOT> // aside' }), 'U_BOT')).toBe(
      false,
    )
    expect(isActionableMention(makeMentionEvent({ text: '// <@U_BOT> aside' }), 'U_BOT')).toBe(
      false,
    )
    expect(isActionableMention(makeMentionEvent({ text: '<@U_BOT> //' }), 'U_BOT')).toBe(false)
  })

  it('stays actionable for mid-text // (AC-3)', () => {
    expect(isActionableMention(makeMentionEvent({ text: '<@U_BOT> a // b' }), 'U_BOT')).toBe(true)
  })
})
