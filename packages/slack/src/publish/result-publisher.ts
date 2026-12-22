import type { App } from '@slack/bolt'
import type { ResultMessage, ResultPublisher } from '@learnn/shared'
import { toBlocks, toMrkdwn } from '../publish.js'

/** Render the result text as a Block Kit section (the message body). */
export function toResultBlocks(
  text: string,
): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
  return toBlocks(toMrkdwn(text))
}

/** Publishes the final result + file attachments through the Bolt web client. */
export class BoltSlackResultPublisher implements ResultPublisher {
  constructor(private readonly app: App) {}

  async publishResult(message: ResultMessage): Promise<void> {
    await this.app.client.chat.postMessage({
      channel: message.channelId,
      thread_ts: message.threadTs,
      text: toMrkdwn(message.text),
      blocks: toResultBlocks(message.text),
    })
    // The final-result message is now posted. Any upload failure happens AFTER
    // the post, so it must carry `posted: true` — the once-only boundary
    // (publishFinalResult) records the run on a post-before-upload failure so a
    // re-delivery never posts a second final-result message (AC-1, r0-1). A
    // failure before this point (chat.postMessage throwing) propagates raw, with
    // nothing posted, so a retry correctly re-posts.
    try {
      for (const file of message.files) {
        await this.app.client.files.uploadV2({
          channel_id: message.channelId,
          thread_ts: message.threadTs,
          filename: file.name,
          content: file.content,
        })
      }
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        posted: true,
      })
    }
  }
}
