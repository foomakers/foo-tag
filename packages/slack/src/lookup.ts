import { webApi } from '@slack/bolt'
import type { ChannelLookup, ChannelLookupResult } from '@learnn/shared'

const TIMEOUT_MS = 5000
/** What the app needs to see public and private channels. */
const SCOPES = ['channels:read', 'groups:read']

function failure(error: unknown): ChannelLookupResult {
  if (!(error instanceof webApi.WebAPIPlatformError)) return { status: 'unreachable' }
  const { error: code, needed } = error.data as { error: string; needed?: string }
  if (code === 'channel_not_found') return { status: 'unknown' }
  if (code !== 'missing_scope') return { status: 'unreachable' }
  const named = SCOPES.filter(scope => needed?.split(',').includes(scope))
  return { status: 'missing-scope', scope: (named.length ? named : SCOPES).join(', ') }
}

/** Looks a Slack channel up with the bot token. Slack hides a private channel the bot is not in. */
export function slackChannelLookup(
  botToken: string,
  options: { slackApiUrl?: string } = {},
): ChannelLookup {
  const client = new webApi.WebClient(botToken, {
    ...options,
    timeout: TIMEOUT_MS,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  })
  return async channelId => {
    if (!/^[CG][A-Z0-9]+$/.test(channelId)) return { status: 'bad-id' }
    try {
      const { channel } = await client.conversations.info({ channel: channelId })
      if (!channel?.is_member) return { status: 'not-member' }
      return { status: 'found', name: channel.name || channelId }
    } catch (error) {
      return failure(error)
    }
  }
}
