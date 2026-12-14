import type { QuestionPost, QuestionPublisher } from '../publish/question-blocks.js'
import type { SlackPublisher, ThreadReply } from '../publish.js'
import type { RawEventStore, PersistResult } from '../event-log.js'
import { replyThreadTs, type SlackMessageEvent } from '../events.js'

/** Records every reply so a test can assert what was posted and how many. */
export class FakeSlackPublisher implements SlackPublisher {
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

const eventKey = (event: SlackMessageEvent) =>
  JSON.stringify([event.teamId, event.channelId, event.eventId])

/**
 * In-memory raw event store with the same dedup contract as the SQLite one, plus
 * an append-only `order` log shared with an ack fake to prove persist-before-ack.
 */
export class FakeRawEventStore implements RawEventStore {
  private readonly seen = new Set<string>()
  private readonly refusals = new Map<string, string>()
  constructor(readonly order: string[] = []) {}

  persist(event: SlackMessageEvent): PersistResult {
    const key = eventKey(event)
    this.order.push('persist')
    if (this.seen.has(key)) return { isNew: false }
    this.seen.add(key)
    return { isNew: true }
  }

  deferRefusal(event: SlackMessageEvent): void {
    this.refusals.set(eventKey(event), replyThreadTs(event))
  }

  claimRefusal(event: SlackMessageEvent): string | undefined {
    const key = eventKey(event)
    const thread = this.refusals.get(key)
    this.refusals.delete(key)
    return thread
  }
}

/** An ack that records its invocation into a shared order log. */
export function makeRecordingAck(order: string[]): () => Promise<void> {
  return async () => {
    order.push('ack')
  }
}

/** A valid mention event; override any field for a specific case. */
export function makeMentionEvent(overrides: Partial<SlackMessageEvent> = {}): SlackMessageEvent {
  return {
    teamId: 'T1',
    channelId: 'C_LEARNN_TAG',
    eventId: 'Ev1',
    userId: 'U_HUMAN',
    text: 'hey <@U_BOT> help',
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
