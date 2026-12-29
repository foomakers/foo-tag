import { slackTokensSchema, type ConfigStore, type Logger, type SecretStore } from '@learnn/shared'

export type ChatTokenVerdict =
  | { status: 'accepted'; botUserId: string; botName: string; scopesVerified: boolean }
  | { status: 'missing-scope'; scopes: string[] }
  | { status: 'refused' }
  | { status: 'unreachable' }

export interface ConnectChatDeps {
  config: Pick<ConfigStore, 'putWorkspace'>
  /** Write-only: a stored secret is never read here (ADR-018). */
  secrets: Pick<SecretStore, 'put'>
  checkToken: (botToken: string) => Promise<ChatTokenVerdict>
  isSigningSecret: (value: string) => boolean
  logger: Pick<Logger, 'info'>
}

export type ConnectChatOutcome =
  | { status: 'saved'; botName: string; scopesVerified: boolean }
  | { status: 'invalid'; field: string }
  | { status: 'missing-scope'; scopes: string[] }
  | { status: 'token-refused' | 'slack-unreachable' }

const invalid = (field: PropertyKey | undefined): ConnectChatOutcome => ({
  status: 'invalid',
  field: typeof field === 'string' ? field : 'change',
})

/**
 * Connects the chat app: the bot token is checked, both values are stored as secrets, then their
 * references are saved with the bot's identity in one write. A failure at any step leaves the
 * previous connection in use; a secrets or store failure throws.
 */
export async function connectChat(
  deps: ConnectChatDeps,
  actor: string,
  request: unknown,
): Promise<ConnectChatOutcome> {
  const { data, error } = slackTokensSchema.safeParse(request)
  if (!data) return invalid(error.issues[0]?.path[0])
  const { botToken, signingSecret } = data
  if (!deps.isSigningSecret(signingSecret)) return invalid('signingSecret')
  const verdict = await deps.checkToken(botToken)
  if (verdict.status === 'refused') return { status: 'token-refused' }
  if (verdict.status === 'unreachable') return { status: 'slack-unreachable' }
  if (verdict.status === 'missing-scope') return verdict

  const { botUserId, botName, scopesVerified } = verdict
  const access = {
    botTokenRef: await deps.secrets.put('slack/bot-token', botToken),
    signingSecretRef: await deps.secrets.put('slack/signing-secret', signingSecret),
  }
  await deps.config.putWorkspace({ client: 'slack', botUserId, botName, access })
  const fields = ['botToken', 'signingSecret']
  deps.logger.info({ actor, target: 'slack', fields }, 'console setting saved')
  return { status: 'saved', botName, scopesVerified }
}
