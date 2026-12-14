type Block = Record<string, unknown> & { type: string }

const section = (text: string): Block => ({ type: 'section', text: { type: 'mrkdwn', text } })

/** Text-first: the prompt, then one labelled button per option. The action id binds the question. */
export function questionBlocks(questionId: number, prompt: string, options: string[]): Block[] {
  return [
    section(prompt),
    {
      type: 'actions',
      elements: options.map((option, i) => ({
        type: 'button',
        text: { type: 'plain_text', text: option },
        action_id: `question:${questionId}:${i}`,
        value: option,
      })),
    },
  ]
}

export function resolvedBlocks(prompt: string, chosen: string): Block[] {
  return [section(prompt), section(`Answered: ${chosen}`)]
}

/** The question id encoded in a button's action id; the persisted row is the source of truth. */
export function parseQuestionAction(actionId: string): number | undefined {
  const m = /^question:(\d+):\d+$/.exec(actionId)
  return m ? Number(m[1]) : undefined
}

export interface QuestionPost {
  channelId: string
  threadTs: string
  questionId: number
  prompt: string
  options: string[]
}

/** Posts and updates question messages; kept apart from SlackPublisher so existing fakes stay valid. */
export interface QuestionPublisher {
  /** Returns the posted message ts. */
  postQuestion(post: QuestionPost): Promise<string>
  resolveQuestion(
    channelId: string,
    messageTs: string,
    prompt: string,
    chosen: string,
  ): Promise<void>
  postEphemeral(channelId: string, userId: string, threadTs: string, text: string): Promise<void>
}
