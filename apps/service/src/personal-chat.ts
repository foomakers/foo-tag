import { createHash } from 'node:crypto'
import { runOnce } from '@learnn/integrity'
import { presentUnauthorized } from '@learnn/collaboration'
import {
  replyThreadTs,
  type ChannelMessage,
  type ConversationPublisher,
  type IntegrityStore,
} from '@learnn/shared'
import {
  dispatchPersonal,
  parsePersonalCommand,
  personalRunId,
  type PersonalIngressDeps,
} from './runner/personal-request.js'
export type PersonalControl = Pick<PersonalIngressDeps, 'approved' | 'enqueue' | 'revocations'> & {
  channelEnabled(teamId: string, channelId: string): Promise<boolean>
}
interface ChatDeps {
  readonly personal?: PersonalIngressDeps & Pick<PersonalControl, 'channelEnabled'>
  readonly integrity: IntegrityStore
  readonly publisher: Pick<ConversationPublisher, 'publishInThread'>
  readonly known: (channel: string) => Promise<boolean>
}
const messages = {
  queued: 'Personal turn queued for the shared channel.',
  revoked:
    'Your personal provider access for pending and active turns has been revoked. Other channel participants and conversation are unchanged.',
  unavailable: 'Personal subscription unavailable. No paid fallback.',
  unauthorized: presentUnauthorized(),
  invalid: 'Usage: personal claude-code|codex <request>; personal revoke claude-code|codex.',
}

function queuedReceipt(event: ChannelMessage, provider: 'claude-code' | 'codex') {
  const coordinates = `${event.teamId} ${event.channelId} ${personalRunId(event)}`
  return provider === 'claude-code'
    ? `Personal turn queued. Open your private runner terminal with \`claude ${coordinates}\`.`
    : `Personal turn queued. Continue in your private Codex sign-in client with run coordinates \`${coordinates}\`.`
}

/** Always consumes explicit personal commands, even when deployment is unavailable. */
export async function routePersonalMessage(
  deps: ChatDeps,
  event: ChannelMessage,
  acknowledge: () => Promise<void> | void,
) {
  const explicit = parsePersonalCommand(event.text)
  const enabled = deps.personal
    ? await deps.personal.channelEnabled(event.teamId, event.channelId).catch(() => undefined)
    : false
  if (!explicit && enabled === false) return false
  const command = explicit ?? { type: 'invalid' as const }
  if (event.addressed === false || !(await deps.known(event.channelId))) return true
  await acknowledge()
  const key = createHash('sha256')
    .update(JSON.stringify([event.teamId, event.channelId, event.eventId]))
    .digest('hex')
  await runOnce(
    deps.integrity,
    'personal.ingress:' + key,
    { runId: key, type: 'personal.ingress' },
    async () => {
      const result =
        deps.personal && (enabled === true || command.type === 'revoke')
          ? await dispatchPersonal(deps.personal, event, command)
          : 'unavailable'
      await deps.publisher.publishInThread({
        channelId: event.channelId,
        threadTs: replyThreadTs(event),
        text:
          result === 'queued' && command.type === 'run'
            ? queuedReceipt(event, command.provider)
            : messages[result],
      })
    },
  )
  return true
}
