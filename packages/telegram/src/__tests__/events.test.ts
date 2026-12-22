import { describe, expect, it } from 'vitest'
import { openDb } from '@learnn/storage-sqlite'
import { ThreadStore } from '../threads.js'
import { toChannelChange, toChannelMessage } from '../events.js'
import { detectMention, stripMention } from '../mention.js'
import type { TgMessage } from '../types.js'

const BOT = { botUserId: '99', botName: 'learnn_tag_bot' }
const ctx = () => ({ ...BOT, threads: new ThreadStore(openDb(':memory:')) })

const base = (over: Partial<TgMessage> = {}): TgMessage => ({
  message_id: 10,
  chat: { id: -100 },
  from: { id: 7 },
  text: '@learnn_tag_bot run review: please',
  entities: [{ type: 'mention', offset: 0, length: 15 }],
  ...over,
})

describe('mention', () => {
  it('detects @name entities and text_mention of the bot, strips the handle', () => {
    expect(detectMention(base(), BOT)).toBe(true)
    const byId = base({
      text: 'hey run it',
      entities: [{ type: 'text_mention', offset: 0, length: 3, user: { id: 99 } }],
    })
    expect(detectMention(byId, BOT)).toBe(true)
    expect(detectMention(base({ entities: [] }), BOT)).toBe(false)
    expect(
      detectMention(
        base({ text: '@other_bot hi', entities: [{ type: 'mention', offset: 0, length: 10 }] }),
        BOT,
      ),
    ).toBe(false)
    expect(stripMention('@Learnn_Tag_Bot  run   x', 'learnn_tag_bot')).toBe('run x')
  })
})

describe('toChannelMessage', () => {
  it('maps a mention: key fields, mention stripped, plain id as thread root', () => {
    const m = toChannelMessage(base(), 5, ctx())
    expect(m).toMatchObject({
      teamId: 'telegram',
      channelId: '-100',
      eventId: '5',
      userId: '7',
      text: 'run review: please',
      ts: '10',
    })
    expect(m?.threadTs).toBeUndefined()
  })

  it('treats a reply to a bot message as addressed and joins the stored thread', () => {
    const c = ctx()
    c.threads.record('-100', '55', '40')
    const reply = base({
      text: 'and then?',
      entities: [],
      reply_to_message: { message_id: 55, chat: { id: -100 }, from: { id: 99, is_bot: true } },
    })
    expect(toChannelMessage(reply, 6, c)).toMatchObject({ text: 'and then?', threadTs: '40' })
  })

  it('falls back to the replied message as chain root when the chain is unknown', () => {
    const reply = base({
      entities: [{ type: 'mention', offset: 0, length: 15 }],
      reply_to_message: { message_id: 30, chat: { id: -100 }, from: { id: 5 } },
    })
    expect(toChannelMessage(reply, 6, ctx())?.threadTs).toBe('30')
  })

  it('uses the forum topic id as thread', () => {
    const topic = base({
      chat: { id: -100, is_forum: true },
      message_thread_id: 321,
      is_topic_message: true,
    })
    expect(toChannelMessage(topic, 7, ctx())?.threadTs).toBe('321')
  })

  it('records the incoming message so a later reply to it joins the same chain', () => {
    const c = ctx()
    toChannelMessage(
      base({ reply_to_message: { message_id: 30, chat: { id: -100 }, from: { id: 5 } } }),
      6,
      c,
    )
    expect(c.threads.lookup('-100', '10')).toBe('30')
  })

  it.each([
    ['bot author', { from: { id: 8, is_bot: true } }],
    ['self', { from: { id: 99 } }],
    ['no author', { from: undefined }],
    ['no text', { text: undefined, entities: undefined }],
    [
      '// note',
      { text: '@learnn_tag_bot // fyi', entities: [{ type: 'mention', offset: 0, length: 15 }] },
    ],
    ['not addressed', { entities: [] }],
  ])('ignores %s', (_name, over) => {
    expect(toChannelMessage(base(over as Partial<TgMessage>), 8, ctx())).toBeNull()
  })

  it('flags attachments without reading them', () => {
    const m = toChannelMessage(base({ document: { file_id: 'f' } }), 9, ctx())
    expect(m?.hasAttachments).toBe(true)
  })

  it('uses the caption when the message has media', () => {
    const m = toChannelMessage(
      base({
        text: undefined,
        entities: undefined,
        caption: '@learnn_tag_bot see',
        caption_entities: [{ type: 'mention', offset: 0, length: 15 }],
        photo: [{}],
      }),
      9,
      ctx(),
    )
    expect(m).toMatchObject({ text: 'see', hasAttachments: true })
  })
})

describe('toChannelChange', () => {
  it('maps edited_message to an edited change in the known thread', () => {
    const c = ctx()
    c.threads.record('-100', '10', '3')
    const change = toChannelChange(base({ edit_date: 1700, text: 'new text', entities: [] }), 11, c)
    expect(change).toEqual({
      kind: 'edited',
      teamId: 'telegram',
      channelId: '-100',
      eventId: '11',
      userId: '7',
      messageTs: '10',
      editedTs: '1700',
      threadTs: '3',
      text: 'new text',
    })
  })

  it('strips the mention from an edit and ignores bot authors', () => {
    expect(toChannelChange(base({ edit_date: 1 }), 12, ctx())?.text).toBe('run review: please')
    expect(toChannelChange(base({ from: { id: 99 } }), 12, ctx())).toBeNull()
  })
})
