export const BOT_SCOPES = [
  'app_mentions:read',
  'channels:history',
  'groups:history',
  'channels:read',
  'groups:read',
  'chat:write',
  'reactions:write',
  'files:write',
] as const

/** Link that opens Slack's "create app" page, prefilled for the HTTP ingress. */
export function slackManifestUrl(requestUrl: string): string {
  const manifest = {
    display_information: { name: 'FooTag' },
    features: { bot_user: { display_name: 'FooTag' } },
    oauth_config: { scopes: { bot: BOT_SCOPES } },
    settings: {
      event_subscriptions: {
        request_url: requestUrl,
        bot_events: ['app_mention', 'message.channels', 'message.groups'],
      },
      interactivity: { is_enabled: true, request_url: requestUrl },
      socket_mode_enabled: false,
    },
  }
  const query = new URLSearchParams({ new_app: '1', manifest_json: JSON.stringify(manifest) })
  return `https://api.slack.com/apps?${query}`
}
