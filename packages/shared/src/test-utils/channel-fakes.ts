import type {
  ChannelMessage,
  ConversationPublisher,
  QuestionPost,
  QuestionPublisher,
  ResultMessage,
  ResultPublisher,
  ThreadReply,
} from '../channel.js'

/** Records every reply so a test can assert what was posted and how many. */
export class FakeConversationPublisher implements ConversationPublisher {
  readonly replies: ThreadReply[] = []
  readonly reactions: Array<{ channelId: string; ts: string; name: string }> = []

  async addReaction(channelId: string, ts: string, name: string): Promise<void> {
    this.reactions.push({ channelId, ts, name })
  }

  nextError?: Error

  async publishInThread(reply: ThreadReply): Promise<void> {
    if (this.nextError) {
      const error = this.nextError
      delete this.nextError
      throw error
    }
    this.replies.push({ ...reply })
  }
}

/** A valid addressed message; override any field for a specific case. */
export function makeChannelMessage(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    teamId: 'T1',
    channelId: 'C_LEARNN_TAG',
    eventId: 'Ev1',
    userId: 'U_HUMAN',
    text: 'hey help',
    ts: '1700000000.000100',
    ...overrides,
  }
}

/** Records question posts, resolved updates and ephemeral refusals. */
export class FakeQuestionPublisher implements QuestionPublisher {
  readonly posts: QuestionPost[] = []
  readonly resolved: Array<{ messageTs: string; chosen: string }> = []
  readonly ephemerals: Array<{ userId: string; text: string }> = []

  async postQuestion(post: QuestionPost): Promise<string> {
    this.posts.push(post)
    return `q-${this.posts.length}`
  }

  async resolveQuestion(
    _channelId: string,
    messageTs: string,
    _prompt: string,
    chosen: string,
  ): Promise<void> {
    this.resolved.push({ messageTs, chosen })
  }

  async postEphemeral(
    _channelId: string,
    userId: string,
    _threadTs: string,
    text: string,
  ): Promise<void> {
    this.ephemerals.push({ userId, text })
  }
}

/**
 * A fake implementing the {@link ResultPublisher} port (ADR-001,
 * no `vi.mock`). Records every message so a test can assert how many were posted
 * and with which attachments. Optionally fails the next upload to drive AC-4.
 */
export class FakeResultPublisher implements ResultPublisher {
  readonly published: ResultMessage[] = []
  private failWith: string | null = null
  private failAfterPost = false

  /** Arm the next `publishResult` call to throw, simulating an upload failure. */
  failNextUpload(reason: string): void {
    this.failWith = reason
    this.failAfterPost = false
  }

  /**
   * Arm the next `publishResult` to record the message (the post succeeded) and
   * THEN throw, modelling the real adapter publisher whose
   * `files.uploadV2` fails after `chat.postMessage` has already posted. The
   * thrown error carries `posted: true` so a coordinator can tell this apart
   * from a post that never happened (atomic {@link failNextUpload}).
   */
  failNextUploadAfterPost(reason: string): void {
    this.failWith = reason
    this.failAfterPost = true
  }

  async publishResult(message: ResultMessage): Promise<void> {
    if (this.failWith !== null) {
      const reason = this.failWith
      const afterPost = this.failAfterPost
      this.failWith = null
      this.failAfterPost = false
      if (afterPost) {
        this.published.push(message)
        throw Object.assign(new Error(reason), { posted: true })
      }
      throw new Error(reason)
    }
    this.published.push(message)
  }
}
