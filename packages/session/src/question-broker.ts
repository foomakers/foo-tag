import {
  CLOSE_ACTION,
  LINK_ACTION,
  presentCloseExpired,
  presentLinkClickExpired,
  presentLinkRefused,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import {
  type AnswerHandler,
  type AnswerOutcome as Outcome,
  type ChannelAnswer,
  type Question,
  type QuestionPublisher,
  type QuestionStore,
  type RaiseQuestion,
} from '@learnn/shared'

export interface QuestionBrokerDeps {
  questions: QuestionStore
  publisher: QuestionPublisher
  /** ids of the channel's admins, read live. */
  admins: (channelId: string) => string[] | Promise<string[]>
  /** Delivers the chosen option to the job/run that raised the question. Durable before the ack. */
  handBack: (question: Question) => void | Promise<void>
  /** Live permission recheck on click (e.g. command allowlist), by user id; false refuses. */
  permit?: (question: Question, actorId: string) => boolean
  now?: () => number
  /** How long a raised question stays answerable. */
  ttlMs: number
}

const NOTICES = {
  refused: 'Only the requester or a channel admin can answer this question.',
  expired: 'This question has expired.',
  unknown: 'This question is no longer available.',
} as const

function refusalNotice(asked: Question | undefined, kind: keyof typeof NOTICES): string {
  if (kind === 'unknown') return NOTICES[kind]
  if (asked?.action === LINK_ACTION)
    return kind === 'expired' ? presentLinkClickExpired() : presentLinkRefused()
  if (asked?.action !== CLOSE_ACTION) return NOTICES[kind]
  return kind === 'expired' ? presentCloseExpired() : presentUnauthorizedCommand()
}

/** Session side of a question: a run or the coordinator raises it and gets the chosen option back. */
export class QuestionBroker implements AnswerHandler<Outcome> {
  constructor(private readonly deps: QuestionBrokerDeps) {}

  async raise(input: Omit<RaiseQuestion, 'expiresAt'> & { expiresAt?: number }): Promise<Question> {
    const { questions, publisher, now = Date.now, ttlMs } = this.deps
    const q = await questions.raise({ ...input, expiresAt: input.expiresAt ?? now() + ttlMs })
    const ts = await publisher.postQuestion({
      channelId: q.channelId,
      threadTs: q.threadTs,
      questionId: q.id,
      prompt: q.prompt,
      options: q.options,
    })
    await questions.setMessageTs(q.id, ts)
    return { ...q, messageTs: ts }
  }

  /** Persist-before-ack: authorize, close or record, and hand the answer back. */
  resolve = async (action: ChannelAnswer): Promise<Outcome> => {
    const { questions, admins, handBack, permit } = this.deps
    const asked = await questions.find(action.questionId)
    if (asked && permit && !permit(asked, action.userId)) return { kind: 'refused' }
    const outcome = await questions.answer(
      action.questionId,
      { actorId: action.userId, option: action.option, actionKey: action.actionKey },
      asked?.action === LINK_ACTION ? [] : await admins(action.channelId),
    )
    if (outcome.kind === 'closed') await handBack(outcome.question)
    return outcome
  }

  respond = async (action: ChannelAnswer, outcome: Outcome): Promise<void> => {
    const { publisher, questions } = this.deps
    if (outcome.kind === 'closed') {
      const { messageTs = action.messageTs, prompt, chosenOption } = outcome.question
      await publisher.resolveQuestion(action.channelId, messageTs, prompt, chosenOption ?? '')
    } else if (
      outcome.kind === 'refused' ||
      outcome.kind === 'expired' ||
      outcome.kind === 'unknown'
    ) {
      const asked = await questions.find(action.questionId)
      const notice = refusalNotice(asked, outcome.kind)
      await publisher.postEphemeral(action.channelId, action.userId, asked?.threadTs ?? '', notice)
    }
  }
}
