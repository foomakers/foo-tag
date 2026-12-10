import { describe, it, expect } from 'vitest'
import {
  toResultBlocks,
  type ResultMessage,
  type SlackResultPublisher,
} from './result-publisher.js'

/** A fake implementing the real interface — records every published message. */
class RecordingResultPublisher implements SlackResultPublisher {
  readonly published: ResultMessage[] = []
  async publishResult(message: ResultMessage): Promise<void> {
    this.published.push(message)
  }
}

describe('toResultBlocks', () => {
  it('renders the text as a single mrkdwn section', () => {
    expect(toResultBlocks('done')).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: 'done' } },
    ])
  })
})

describe('SlackResultPublisher (fake)', () => {
  it('records the message and its passing attachments in-thread', async () => {
    const publisher = new RecordingResultPublisher()
    const message: ResultMessage = {
      channelId: 'C1',
      threadTs: '1700000000.0001',
      text: 'Final result',
      files: [{ name: 'report.md', content: 'ok' }],
    }
    await publisher.publishResult(message)
    expect(publisher.published).toEqual([message])
  })
})
