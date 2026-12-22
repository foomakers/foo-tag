import type { ResultMessage, ResultPublisher } from '@learnn/shared'
import type { TelegramApi } from '../api.js'
import type { TelegramConversationPublisher } from './conversation.js'

/** Final result: chunked text, then each file as a document, all in the thread's chain. */
export class TelegramResultPublisher implements ResultPublisher {
  constructor(
    private readonly api: TelegramApi,
    private readonly conversation: TelegramConversationPublisher,
  ) {}

  async publishResult(message: ResultMessage): Promise<void> {
    await this.conversation.sendText(message, message.text)
    // The text is out: an upload failure must carry `posted: true` so a redelivery never reposts it.
    try {
      for (const file of message.files) {
        await this.api.sendDocument(
          {
            chat_id: message.channelId,
            reply_parameters: JSON.stringify({
              message_id: Number(message.threadTs),
              allow_sending_without_reply: true,
            }),
          },
          file,
        )
      }
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        posted: true,
      })
    }
  }
}
