import type { App } from '@slack/bolt'
import { toBlocks } from '../publish.js'

/** A file attached to the final result — only `/out` files that passed the checks. */
export interface AttachedFile {
  readonly name: string
  readonly content: string
}

/** The final-result message posted once in the thread, with its passing files. */
export interface ResultMessage {
  readonly channelId: string
  readonly threadTs: string
  readonly text: string
  readonly files: readonly AttachedFile[]
}

/**
 * Posts the final-result message and uploads the passing `/out` files, always in
 * the originating thread and only through the `slack` package (AC-1, AC-2).
 * Withheld files never reach a publisher: they are absent from `files`.
 */
export interface SlackResultPublisher {
  publishResult(message: ResultMessage): Promise<void>
}

/** Render the result text as a Block Kit section (the message body). */
export function toResultBlocks(
  text: string,
): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
  return toBlocks(text)
}

/** Publishes the final result + file attachments through the Bolt web client. */
export class BoltSlackResultPublisher implements SlackResultPublisher {
  constructor(private readonly app: App) {}

  async publishResult(message: ResultMessage): Promise<void> {
    await this.app.client.chat.postMessage({
      channel: message.channelId,
      thread_ts: message.threadTs,
      text: message.text,
      blocks: toResultBlocks(message.text),
    })
    for (const file of message.files) {
      await this.app.client.files.uploadV2({
        channel_id: message.channelId,
        thread_ts: message.threadTs,
        filename: file.name,
        content: file.content,
      })
    }
  }
}
