import { parseQuestionAction } from './publish/question-blocks.js'
import type { AckFn, AnswerHandler, ChannelAnswer } from '@learnn/shared'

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
export function normalizeBlockAction(body: unknown): ChannelAnswer | null {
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

export type ReceiveActionDeps<Outcome> = AnswerHandler<Outcome>

/** Same persist-before-ack invariant as {@link receiveEvent}, for interactive clicks. */
export async function receiveBlockAction<Outcome>(
  deps: ReceiveActionDeps<Outcome>,
  action: ChannelAnswer,
  ack: AckFn,
): Promise<void> {
  const outcome = await deps.resolve(action)
  await ack()
  await deps.respond(action, outcome)
}
