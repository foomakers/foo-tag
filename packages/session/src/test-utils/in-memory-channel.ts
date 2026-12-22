import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
} from '@learnn/shared/test-utils'
import type { ChannelMessage } from '@learnn/shared'

/**
 * A second, client-free implementation of the channel ports. Inbound: delivers
 * neutral messages to the core, collapsing a redelivery of the same event.
 * Outbound: records what the core publishes. No chat client is involved.
 */
export class InMemoryChannel {
  readonly publisher = new FakeConversationPublisher()
  readonly questions = new FakeQuestionPublisher()
  private readonly seen = new Set<string>()

  constructor(private readonly process: (message: ChannelMessage) => Promise<void>) {}

  /** Deliver one addressed message; a repeated (workspace, channel, event) is dropped. */
  async deliver(overrides: Partial<ChannelMessage> = {}): Promise<ChannelMessage> {
    const message = makeChannelMessage(overrides)
    const key = JSON.stringify([message.teamId, message.channelId, message.eventId])
    if (!this.seen.has(key)) {
      this.seen.add(key)
      await this.process(message)
    }
    return message
  }
}
