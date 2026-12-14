import type { Question, RaiseQuestion, SqliteQuestions } from '@learnn/collaboration'
import type { QuestionPublisher, ReceiveActionDeps, SlackBlockAction } from '@learnn/slack'

type Outcome = ReturnType<SqliteQuestions['answer']>

export interface QuestionBrokerDeps {
  questions: SqliteQuestions
  publisher: QuestionPublisher
  /** Slack ids of the channel's admins, read live. */
  admins: (channelId: string) => string[]
  /** Delivers the chosen option to the job/run that raised the question. Synchronous and durable. */
  handBack: (question: Question) => void
  now?: () => number
  /** How long a raised question stays answerable. */
  ttlMs: number
}

const NOTICES = {
  refused: 'Only the requester or a channel admin can answer this question.',
  expired: 'This question has expired.',
  unknown: 'This question is no longer available.',
} as const

/** Session side of a question: a run or the coordinator raises it and gets the chosen option back. */
export class QuestionBroker implements ReceiveActionDeps<Outcome> {
  constructor(private readonly deps: QuestionBrokerDeps) {}

  async raise(input: Omit<RaiseQuestion, 'expiresAt'>): Promise<Question> {
    const { questions, publisher, now = Date.now, ttlMs } = this.deps
    const q = questions.raise({ ...input, expiresAt: now() + ttlMs })
    const ts = await publisher.postQuestion({
      channelId: q.channelId,
      threadTs: q.threadTs,
      questionId: q.id,
      prompt: q.prompt,
      options: q.options,
    })
    questions.setMessageTs(q.id, ts)
    return { ...q, messageTs: ts }
  }

  /** Persist-before-ack: authorize, close or record, and hand the answer back. */
  resolve = (action: SlackBlockAction): Outcome => {
    const { questions, admins, handBack } = this.deps
    const outcome = questions.answer(
      action.questionId,
      { actorId: action.userId, option: action.option, actionKey: action.actionKey },
      admins(action.channelId),
    )
    if (outcome.kind === 'closed') handBack(outcome.question)
    return outcome
  }

  respond = async (action: SlackBlockAction, outcome: Outcome): Promise<void> => {
    const { publisher, questions } = this.deps
    if (outcome.kind === 'closed') {
      const { messageTs = action.messageTs, prompt, chosenOption } = outcome.question
      await publisher.resolveQuestion(action.channelId, messageTs, prompt, chosenOption ?? '')
    } else if (
      outcome.kind === 'refused' ||
      outcome.kind === 'expired' ||
      outcome.kind === 'unknown'
    ) {
      const thread = questions.find(action.questionId)?.threadTs ?? ''
      await publisher.postEphemeral(action.channelId, action.userId, thread, NOTICES[outcome.kind])
    }
  }
}
