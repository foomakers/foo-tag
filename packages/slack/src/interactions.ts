import { parseQuestionAction } from './publish/question-blocks.js'
import type { AckFn } from './receive.js'

/** A question-button click, normalized across the transport boundary. */
export interface SlackBlockAction {
  teamId: string
  channelId: string
  userId: string
  questionId: number
  option: string
  /** Same for every Slack redelivery of one click. */
  actionKey: string
  messageTs: string
}

interface RawBlockActionBody {
  team?: { id?: string }
  user?: { id?: string }
  channel?: { id?: string }
  container?: { message_ts?: string }
  actions?: Array<{ action_id?: string; value?: string; action_ts?: string }>
}

function clickOf(b: RawBlockActionBody) {
  const a = b.actions?.[0]
  const { id: userId } = b.user ?? {}
  const { id: channelId } = b.channel ?? {}
  if (!userId || !channelId || a?.value === undefined) return null
  return { userId, channelId, value: a.value, actionId: a.action_id ?? '', ts: a.action_ts ?? '' }
}

/** Null for anything that is not one of our question buttons. */
export function normalizeBlockAction(body: unknown): SlackBlockAction | null {
  const b = body as RawBlockActionBody
  const click = clickOf(b)
  const questionId = parseQuestionAction(click?.actionId ?? '')
  if (click === null || questionId === undefined) return null
  return {
    teamId: b.team?.id ?? '',
    channelId: click.channelId,
    userId: click.userId,
    questionId,
    option: click.value,
    actionKey: `${click.userId}:${click.ts}`,
    messageTs: b.container?.message_ts ?? '',
  }
}

export interface ReceiveActionDeps<Outcome> {
  /** Synchronous and durable: runs before the ack. */
  resolve: (action: SlackBlockAction) => Outcome
  /** Visible effects (message update, ephemeral refusal) after the ack. */
  respond: (action: SlackBlockAction, outcome: Outcome) => Promise<void>
}

/** Same persist-before-ack invariant as {@link receiveEvent}, for interactive clicks. */
export async function receiveBlockAction<Outcome>(
  deps: ReceiveActionDeps<Outcome>,
  action: SlackBlockAction,
  ack: AckFn,
): Promise<void> {
  const outcome = deps.resolve(action)
  await ack()
  await deps.respond(action, outcome)
}
