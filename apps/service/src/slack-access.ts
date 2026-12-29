import { SECRET_TTL_MS, type AppConfig, type ConfigStore, type SecretStore } from '@learnn/shared'

/** The Slack connection in force: the bot identity and the one secret the host reads. */
export interface SlackAccess {
  botUserId: string
  botName: string
  value: string
}

interface SlackSource {
  store: Pick<ConfigStore, 'getWorkspace'>
  config: Pick<AppConfig, 'slack'>
  /** Absent: this host cannot read what the console saved, so the environment stays in force. */
  secrets: Pick<SecretStore, 'get'> | undefined
  secret: 'botToken' | 'signingSecret'
  now?: (() => number) | undefined
}

/** The console's connection wins; one saved but unreadable is none, never the environment's. */
async function read({ store, config, secrets, secret }: SlackSource) {
  const saved = secrets && (await store.getWorkspace('slack'))
  if (secrets && saved?.access) {
    const value = await secrets.get(saved.access[`${secret}Ref`])
    const { botUserId, botName } = saved
    return value === undefined ? undefined : { botUserId, botName, value }
  }
  if (!config.slack) return undefined
  const { botUserId, botName } = config.slack
  return { botUserId, botName, value: config.slack[secret] }
}

/** A found connection is reused for {@link SECRET_TTL_MS}; a miss or a failure is asked again. */
export function currentSlack(source: SlackSource): () => Promise<SlackAccess | undefined> {
  const now = source.now ?? (() => Date.now())
  let hit: { access: SlackAccess; at: number } | undefined
  return async () => {
    if (hit && now() - hit.at < SECRET_TTL_MS) return hit.access
    const at = now()
    const access = await read(source)
    hit = access && { access, at }
    return access
  }
}

/** The config the core is built from: `access` as its Slack bot, or no Slack at all. */
export function withSlack(config: AppConfig, access: SlackAccess | undefined): AppConfig {
  if (!access) {
    if (!config.slack) return config
    const { botUserId = '', botName = '' } = config.telegram ?? {}
    return { ...config, slack: undefined, channel: { botUserId, botName } }
  }
  const { botUserId, botName, value } = access
  return {
    ...config,
    slack: {
      appToken: '',
      signingSecret: '',
      ...config.slack,
      botToken: value,
      botUserId,
      botName,
    },
    channel: { botUserId, botName },
  }
}
