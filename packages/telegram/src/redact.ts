/** Any `/bot<id>:<secret>` URL segment, whether or not it is the configured token. */
const BOT_URL = /\/bot\d+:[A-Za-z0-9_-]+/g

/** Strip the bot token (and bot-URL credentials) from text bound for logs or errors. */
export function redactToken(text: string, token: string): string {
  const known = token ? text.split(token).join('<redacted>') : text
  return known.replace(BOT_URL, '/bot<redacted>')
}
