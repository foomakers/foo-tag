/**
 * Channel-neutral ports between the core and a chat client adapter.
 * Ids are opaque strings; the adapter owns mention parsing, filtering,
 * rendering and client limits. Field names `teamId`/`channelId`/`ts`/`threadTs`
 * are kept so stored rows need no migration: they are (workspace, channel,
 * message, thread) opaque ids.
 */

/** Conversation identity: (workspace, channel, thread), opaque strings. */
export interface ConversationKey {
  workspace: string
  channel: string
  thread: string
}

/** An addressed message. Mention and addressing are resolved: `text` has no client markup. */
export interface ChannelMessage {
  /** Workspace id. */
  teamId: string
  channelId: string
  /** Delivery id — the idempotency token for persist + dedup. */
  eventId: string
  /** Author id. */
  userId: string
  /** Request text with the bot mention already removed. */
  text: string
  /** Message id (root id when not threaded). */
  ts: string
  /** Thread root id when the message is inside a thread. */
  threadTs?: string
  /** Set when the message carries files; they are never downloaded or read. */
  hasAttachments?: boolean
  /** Set by the adapter: false for a plain thread reply not addressed to the bot (never refused publicly). */
  addressed?: boolean
  /** Set by the adapter only. The original denial is final, even after a grant. */
  retryRefusal?: true
  /** A raw duplicate may deliver a saved repository notice only. */
  repositoryNoticeOnly?: true
  /** A held request, run again once the thread's repository was confirmed for it. */
  repositoryConfirmed?: true
}

/** A message's path before any client feedback or job handling starts. */
export type MessageRoute =
  | { kind: 'ignore' }
  | { kind: 'normal'; authorized: boolean }
  | { kind: 'passive'; signal?: AbortSignal }

/** An author's edit or deletion of an earlier message. */
export interface ChannelChange {
  kind: 'edited' | 'deleted'
  teamId: string
  channelId: string
  eventId: string
  userId: string
  /** Id of the message that was edited/deleted. */
  messageTs: string
  /** Revision id when supplied for an edit. */
  editedTs?: string
  threadTs?: string
  /** New text (edits only). */
  text?: string
  /** Text before the change, when the client carried it. */
  previousText?: string
}

/** A question-option pick, normalized across the adapter boundary. */
export interface ChannelAnswer {
  teamId: string
  channelId: string
  /** Answerer id. */
  userId: string
  questionId: number
  option: string
  /** Same for every redelivery of one pick. */
  actionKey: string
  /** Id of the question message. */
  messageTs: string
}

/** The thread a reply goes to: the thread root, or the message itself. */
export function replyThreadTs(message: Pick<ChannelMessage, 'ts' | 'threadTs'>): string {
  return message.threadTs ?? message.ts
}

export function conversationKey(
  message: Pick<ChannelMessage, 'teamId' | 'channelId' | 'ts' | 'threadTs'>,
): ConversationKey {
  return { workspace: message.teamId, channel: message.channelId, thread: replyThreadTs(message) }
}

/** A `//` prefix marks a note between people, not a request. */
export function isNote(text: string): boolean {
  return text.startsWith('//')
}

export interface ThreadReply {
  channelId: string
  threadTs: string
  /** Also surface the reply outside the thread, where the client supports it. */
  broadcast?: boolean
  text: string
}

/** Posts replies, always inside the originating thread. */
export interface ConversationPublisher {
  addReaction(channelId: string, ts: string, name: string): Promise<void>
  /** `posted: false` on the error confirms no post; `retryAt` (ms) when rate limited. */
  publishInThread(reply: ThreadReply, kind?: 'reply' | 'refusal'): Promise<void>
}

export interface QuestionPost {
  channelId: string
  threadTs: string
  questionId: number
  prompt: string
  options: string[]
}

/** Posts and updates questions; apart from ConversationPublisher so existing fakes stay valid. */
export interface QuestionPublisher {
  /** Returns the posted message id. */
  postQuestion(post: QuestionPost): Promise<string>
  resolveQuestion(
    channelId: string,
    messageTs: string,
    prompt: string,
    chosen: string,
  ): Promise<void>
  postEphemeral(channelId: string, userId: string, threadTs: string, text: string): Promise<void>
}

/** A file attached to the final result. */
export interface AttachedFile {
  readonly name: string
  readonly content: string
}

/** The final-result message posted once in the thread, with its files. */
export interface ResultMessage {
  readonly channelId: string
  readonly threadTs: string
  readonly text: string
  readonly files: readonly AttachedFile[]
}

export interface ResultPublisher {
  /** False when the destination message was deleted before delivery. */
  publishResult(message: ResultMessage): Promise<boolean | void>
}

export type ChannelLookupResult =
  | { status: 'found'; name: string }
  /** `scope`: the permission the bot's app lacks. */
  | { status: 'missing-scope'; scope: string }
  | { status: 'bad-id' | 'unknown' | 'not-member' | 'unreachable' }

/** What one client's bot sees of a channel. Every failure is an outcome: it never rejects. */
export type ChannelLookup = (channelId: string) => Promise<ChannelLookupResult>

/** Ack callback: the adapter confirms receipt to the client. */
export type AckFn = () => Promise<void>

export interface AnswerHandler<Outcome> {
  /** Durable: settles before the ack. */
  resolve(answer: ChannelAnswer): Promise<Outcome>
  /** Visible effects (message update, ephemeral refusal) after the ack. */
  respond(answer: ChannelAnswer, outcome: Outcome): Promise<void>
}

/** Raised when a refusal reply is confirmed unsent; delivery may be retried once. */
export class UnsentRefusal extends Error {
  constructor(
    cause: Error,
    readonly retryAt?: number,
  ) {
    super(cause.message, { cause })
  }
}

/** A confirmed-unsent repository notice can reclaim only its own persisted input. */
export class UnsentRepositoryNotice extends Error {
  readonly retryAt: number | undefined

  constructor(
    refusal: UnsentRefusal,
    readonly deliver: () => Promise<unknown>,
  ) {
    super(refusal.message, { cause: refusal.cause })
    this.retryAt = refusal.retryAt
  }
}

/** A FIFO drain can report several independent notice failures after delivering later inputs. */
export async function retryRepositoryNotices(error: unknown): Promise<void> {
  if (error instanceof AggregateError) {
    const results = await Promise.allSettled(error.errors.map(retryRepositoryNotices))
    const failures = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length) throw new AggregateError(failures, error.message)
    return
  }
  if (!(error instanceof UnsentRepositoryNotice)) throw error
  const { retryAt } = error
  if (retryAt === undefined) throw error.cause
  await new Promise(resolve => setTimeout(resolve, Math.max(retryAt - Date.now(), 0)))
  try {
    await error.deliver()
  } catch (failure) {
    throw failure instanceof UnsentRepositoryNotice ? failure.cause : failure
  }
}

/** Only a confirmed failure of the refusal itself can reopen delivery. */
export async function publishRefusal(
  publisher: Pick<ConversationPublisher, 'publishInThread'>,
  reply: ThreadReply,
): Promise<void> {
  try {
    await publisher.publishInThread(reply, 'refusal')
  } catch (error) {
    if (error instanceof Error && 'posted' in error && error.posted === false) {
      const retryAt =
        'retryAt' in error && typeof error.retryAt === 'number' ? error.retryAt : undefined
      throw new UnsentRefusal(error, retryAt)
    }
    throw error
  }
}
