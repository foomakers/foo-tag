import { z } from 'zod'
import { legacyProviderSettings, providerSettingsItemSchema } from './provider-settings.js'
import { connectorDefinitionSchema, type ConnectorDefinition } from './connector-config.js'
import { loadLinkConfig, type LinkConfig } from './console-config.js'
import { dockerImageSchema } from './sandbox-config.js'

export const slackUserIdSchema = z
  .string()
  .trim()
  .regex(/^[UW][A-Z0-9]+$/)
export const telegramUserIdSchema = z.string().trim().regex(/^\d+$/)
/** Seed ids are opaque per client; the client's own format is checked against the binding. */
const seedIds = z.array(z.string().trim().min(1)).default([])
/** Telegram chat ids are numbers; no other client's are. */
export const isTelegramChat = (channelId: string) => /^-?\d+$/.test(channelId)

/**
 * Validated application configuration. Bot identity (name and mention handle) and
 * the channel binding are configuration — nothing hard-codes a name (PRD rule 10).
 */
export const DEFAULT_MIN_DISK_BYTES = 1024 ** 3
export const DEFAULT_MIN_MEMORY_BYTES = 512 * 1024 ** 2
export const DEFAULT_SLACK_THREAD_FOLLOW_HOURS = 24

const admissionBytes = z
  .union([z.number(), z.string().trim().min(1)])
  .pipe(z.coerce.number<string | number>().int().nonnegative())

const channelBindingSchema = z.object({
  channelId: z.string().min(1),
  repo: z.string().min(1).optional(),
  allowlist: seedIds,
  admins: seedIds,
  /** Issue tracker of this binding's repository; unset falls back to the global `tracker`. */
  tracker: z.enum(['github', 'linear']).optional(),
  /** Ids of the Connectors this channel enables. */
  connectors: z.array(z.string().min(1)).optional(),
})
export type ChannelBinding = z.infer<typeof channelBindingSchema>

const usesLinear = (c: {
  tracker?: string | undefined
  channels: ReadonlyArray<{ tracker?: string | undefined }>
}) => c.tracker === 'linear' || c.channels.some(b => b.tracker === 'linear')

export const configSchema = z
  .object({
    slack: z
      .object({
        botToken: z.string().min(1),
        appToken: z.string().min(1),
        signingSecret: z.string().min(1),
        /** The bot's Slack user id; a mention arrives as the markup `<@botUserId>`. */
        botUserId: z.string().min(1),
        /** Human-facing mention handle / display name, used in presentation. */
        botName: z.string().min(1),
      })
      .optional(),
    /** Telegram Bot API (long polling); the token stays in the service environment. */
    telegram: z
      .object({
        botToken: z.string().min(1),
        /** The bot's numeric Telegram user id. */
        botUserId: z.string().min(1),
        /** The bot's username, used to detect `@name` mentions and in presentation. */
        botName: z.string().min(1),
      })
      .optional(),
    /** Optional like the others: without a key the console adds the first provider. */
    anthropic: z
      .object({
        apiKey: z.string().min(1),
        model: z.string().min(1),
      })
      .optional(),
    /** Optional providers: a key turns the provider on. */
    openai: z.object({ apiKey: z.string().min(1) }).optional(),
    openrouter: z.object({ apiKey: z.string().min(1) }).optional(),
    /** Allowed models and defaults; `loadConfig` always fills it. */
    providers: providerSettingsItemSchema.optional(),
    /** Configured channels without a repository support chat only. An empty list disables all channels. */
    channels: z
      .array(channelBindingSchema)
      .default([])
      .superRefine((bindings, ctx) => {
        const seen = new Set<string>()
        bindings.forEach(({ channelId }, index) => {
          if (seen.has(channelId))
            ctx.addIssue({
              code: 'custom',
              path: [index, 'channelId'],
              message: `duplicate binding for channel ${channelId}`,
            })
          seen.add(channelId)
        })
      }),
    /** GitHub credentials stay in the service environment. */
    github: z.object({
      token: z.string().min(1).optional(),
      mountToken: z.string().optional(),
      issueWriteToken: z.string().optional(),
      app: z
        .object({
          id: z
            .string('GITHUB_APP_ID is required')
            .trim()
            .regex(/^[1-9]\d*$/, 'Invalid GITHUB_APP_ID'),
          privateKey: z
            .string('GITHUB_APP_PRIVATE_KEY is required')
            .trim()
            .min(1, 'GITHUB_APP_PRIVATE_KEY is required'),
        })
        .optional(),
    }),
    dbPath: z.string().min(1),
    /** Only seed a usable image. Docker validates its required settings at launch. */
    piImage: dockerImageSchema.optional().catch(undefined),
    slackThreadFollowHours: z
      .union([z.literal('off'), z.coerce.number<string | number>().positive()])
      .default(DEFAULT_SLACK_THREAD_FOLLOW_HOURS),
    /** Admission thresholds: a job is refused (visibly) when free disk/memory is below them. */
    admission: z
      .object({
        minDiskBytes: admissionBytes.default(DEFAULT_MIN_DISK_BYTES),
        minMemoryBytes: admissionBytes.default(DEFAULT_MIN_MEMORY_BYTES),
      })
      .default({ minDiskBytes: DEFAULT_MIN_DISK_BYTES, minMemoryBytes: DEFAULT_MIN_MEMORY_BYTES }),
    /** Slack user IDs allowed to run skills and issue stop/resume in the bound channel. */
    commandAllowlist: z.array(z.string()).default([]),
    /** Connector (MCP server) definitions; keys stay in the service environment. */
    connectors: z
      .array(connectorDefinitionSchema)
      .superRefine((definitions, ctx) => {
        const seen = new Set<string>()
        definitions.forEach(({ id }, index) => {
          if (seen.has(id))
            ctx.addIssue({
              code: 'custom',
              path: [index, 'id'],
              message: `duplicate connector ${id}`,
            })
          seen.add(id)
        })
      })
      .optional(),
    /** Issue tracker of the bound repositories; unset means GitHub. */
    tracker: z.enum(['github', 'linear']).optional(),
    /** Linear read access; the token stays in the service environment. */
    linear: z
      .object({
        token: z.string().min(1).optional(),
        teamKey: z.string().min(1).optional(),
      })
      .optional(),
  })
  .superRefine((config, ctx) => {
    config.providers?.models.forEach(({ provider }, index) => {
      if (provider !== 'anthropic' && !config[provider])
        ctx.addIssue({
          code: 'custom',
          path: ['providers', 'models', index, 'provider'],
          message: `provider ${provider} has no API key`,
        })
    })
  })
  .superRefine((config, ctx) => {
    config.channels.forEach((binding, index) => {
      const schema =
        config.telegram && isTelegramChat(binding.channelId)
          ? telegramUserIdSchema
          : slackUserIdSchema
      for (const field of ['allowlist', 'admins'] as const)
        binding[field].forEach((id, at) => {
          if (!schema.safeParse(id).success)
            ctx.addIssue({
              code: 'custom',
              path: ['channels', index, field, at],
              message: `invalid ${field} user id for channel ${binding.channelId}`,
            })
        })
    })
  })
  .superRefine((config, ctx) => {
    const known = new Set(config.connectors?.map(c => c.id))
    config.channels.forEach((binding, index) =>
      binding.connectors?.forEach((id, at) => {
        if (!known.has(id))
          ctx.addIssue({
            code: 'custom',
            path: ['channels', index, 'connectors', at],
            message: `unknown connector ${id} for channel ${binding.channelId}`,
          })
      }),
    )
  })
  .refine(config => !usesLinear(config) || config.linear?.teamKey !== undefined, {
    message: 'LINEAR_TEAM_KEY is required when the tracker is linear',
    path: ['linear', 'teamKey'],
  })
  .refine(config => !usesLinear(config) || config.linear?.token !== undefined, {
    message: 'LINEAR_API_TOKEN is required when the tracker is linear',
    path: ['linear', 'token'],
  })

/** Neutral bot identity the core reads, whichever client serves the chat. Slack wins when both run. */
export type AppConfig = z.infer<typeof configSchema> & {
  channel: { botUserId: string; botName: string }
  link?: LinkConfig
}

/**
 * The one tracker decision: the repo declaration (#43) wins; env fills in when nothing is
 * declared; a disagreement fails fast. Config validation, the connector and the parser all use it.
 */
export function effectiveTracker(
  env: string | undefined,
  declared: 'github' | 'linear' | undefined,
): string | undefined {
  if (declared && env && env !== declared)
    throw new Error(
      `FOO_TAG_TRACKER=${env} contradicts the repo declaration (${declared}); fix one of them`,
    )
  return declared ?? env
}

const ENV_KEYS = {
  telegramBotToken: 'TELEGRAM_BOT_TOKEN',
  telegramBotUserId: 'TELEGRAM_BOT_USER_ID',
  telegramBotName: 'TELEGRAM_BOT_NAME',
  botToken: 'SLACK_BOT_TOKEN',
  appToken: 'SLACK_APP_TOKEN',
  signingSecret: 'SLACK_SIGNING_SECRET',
  botUserId: 'SLACK_BOT_USER_ID',
  botName: 'SLACK_BOT_NAME',
  slackThreadFollowHours: 'SLACK_THREAD_FOLLOW_HOURS',
  anthropicApiKey: 'ANTHROPIC_API_KEY',
  anthropicModel: 'ANTHROPIC_MODEL',
  openaiApiKey: 'OPENAI_API_KEY',
  openrouterApiKey: 'OPENROUTER_API_KEY',
  providers: 'FOO_TAG_PROVIDERS',
  channels: 'FOO_TAG_CHANNELS',
  connectors: 'FOO_TAG_CONNECTORS',
  channelId: 'FOO_TAG_CHANNEL_ID',
  repo: 'FOO_TAG_REPO',
  allowlist: 'FOO_TAG_ALLOWLIST',
  admins: 'FOO_TAG_ADMINS',
  githubToken: 'GITHUB_TOKEN',
  githubMountToken: 'ANTHROPIC_GITHUB_READ_TOKEN',
  githubIssueWriteToken: 'GITHUB_ISSUES_WRITE_TOKEN',
  githubAppId: 'GITHUB_APP_ID',
  githubAppPrivateKey: 'GITHUB_APP_PRIVATE_KEY',
  tracker: 'FOO_TAG_TRACKER',
  linearToken: 'LINEAR_API_TOKEN',
  linearTeamKey: 'LINEAR_TEAM_KEY',
  dbPath: 'DB_PATH',
  piImage: 'PI_IMAGE',
  minDiskBytes: 'ADMISSION_MIN_DISK_BYTES',
  minMemoryBytes: 'ADMISSION_MIN_MEMORY_BYTES',
  commandAllowlist: 'COMMAND_ALLOWLIST',
} as const

/** Parse a comma-separated env value into a trimmed, non-empty string list. */
function parseList(value: string | undefined): string[] {
  if (value === undefined) return []
  return value
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
}

function splitIds(value: string | undefined): string[] | undefined {
  return value?.trim() ? value.split(',') : undefined
}

function jsonArray(raw: string, name: string, what: string): unknown[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${name} must be a JSON array of ${what}`)
  }
  if (!Array.isArray(parsed)) throw new Error(`${name} must be a JSON array of ${what}`)
  return parsed
}

/**
 * Bindings come from `FOO_TAG_CHANNELS` (a JSON array of bindings); without it the
 * legacy single-binding variables define at most one. Bad JSON fails with a clear message.
 */
function loadBindings(env: NodeJS.ProcessEnv): unknown[] {
  const raw = env[ENV_KEYS.channels]?.trim()
  if (raw) return jsonArray(raw, ENV_KEYS.channels, 'channel bindings')
  const legacy = [ENV_KEYS.channelId, ENV_KEYS.repo].some(key => env[key] !== undefined)
  if (!legacy) return []
  return [
    {
      channelId: env[ENV_KEYS.channelId],
      // The legacy single-channel format requires a non-empty repository.
      repo: env[ENV_KEYS.repo] ?? '',
      allowlist: splitIds(env[ENV_KEYS.allowlist]),
      admins: splitIds(env[ENV_KEYS.admins]),
    },
  ]
}

/** Provider key section; a blank key leaves the provider off. */
function keySection(value: string | undefined) {
  const apiKey = value?.trim()
  return apiKey ? { apiKey } : undefined
}

function anthropicSection(env: NodeJS.ProcessEnv) {
  const apiKey = env[ENV_KEYS.anthropicApiKey]
  return apiKey?.trim() ? { apiKey, model: env[ENV_KEYS.anthropicModel] } : undefined
}

/** `FOO_TAG_PROVIDERS` (JSON); unset derives one Anthropic model. Bad JSON: fixed message. */
function loadProviders(env: NodeJS.ProcessEnv): unknown {
  const raw = env[ENV_KEYS.providers]?.trim()
  if (!raw) {
    const model = env[ENV_KEYS.anthropicModel]
    return model ? legacyProviderSettings(model) : undefined
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`${ENV_KEYS.providers} must be a JSON object of provider settings`)
  }
}

/**
 * Build the config object from an environment map, then validate it with the
 * schema. Invalid or missing values raise a ZodError with a clear path.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  declaredTracker?: 'github' | 'linear',
): AppConfig {
  env = { ...env }
  for (const suffix of ['CHANNELS', 'CHANNEL_ID', 'REPO', 'ALLOWLIST', 'ADMINS', 'TRACKER']) {
    env[`FOO_TAG_${suffix}`] ??= env[`LEARNN_TAG_${suffix}`]
  }
  const parsed = configSchema.parse({
    slack: slackSection(env),
    telegram: telegramSection(env),
    anthropic: anthropicSection(env),
    openai: keySection(env[ENV_KEYS.openaiApiKey]),
    openrouter: keySection(env[ENV_KEYS.openrouterApiKey]),
    providers: loadProviders(env),
    channels: loadBindings(env),
    ...connectorsSection(env),
    github: githubSection(env),
    tracker: effectiveTracker(env[ENV_KEYS.tracker], declaredTracker),
    linear: { token: env[ENV_KEYS.linearToken], teamKey: env[ENV_KEYS.linearTeamKey] },
    dbPath: env[ENV_KEYS.dbPath],
    piImage: env[ENV_KEYS.piImage],
    slackThreadFollowHours: env[ENV_KEYS.slackThreadFollowHours],
    admission: {
      minDiskBytes: env[ENV_KEYS.minDiskBytes],
      minMemoryBytes: env[ENV_KEYS.minMemoryBytes],
    },
    commandAllowlist: parseList(env[ENV_KEYS.commandAllowlist]),
  })
  const identity = parsed.slack ?? parsed.telegram
  const link = loadLinkConfig(env)
  return {
    ...parsed,
    channel: { botUserId: identity?.botUserId ?? '', botName: identity?.botName ?? '' },
    ...(link && { link }),
  }
}

/** A host (Socket Mode, long polling) has no console: its client and key come from the environment. */
export function hostConfig(config: AppConfig): AppConfig {
  if (!config.slack && !config.telegram)
    throw new Error('configure a chat client: slack (SLACK_*) or telegram (TELEGRAM_*)')
  if (!config.anthropic) throw new Error(`${ENV_KEYS.anthropicApiKey} is required`)
  return config
}

/** Connector definitions of `FOO_TAG_CONNECTORS`, validated; empty when unset. */
export function connectorDefinitionsFromEnv(env: NodeJS.ProcessEnv): ConnectorDefinition[] {
  const { connectors } = connectorsSection(env)
  return z.array(connectorDefinitionSchema).parse(connectors ?? [])
}

function connectorsSection(env: NodeJS.ProcessEnv): { connectors?: unknown[] } {
  const raw = env[ENV_KEYS.connectors]?.trim()
  return raw ? { connectors: jsonArray(raw, ENV_KEYS.connectors, 'Connector definitions') } : {}
}

function githubSection(env: NodeJS.ProcessEnv) {
  if (!present(env, [ENV_KEYS.githubAppId, ENV_KEYS.githubAppPrivateKey])) {
    return {
      token: env[ENV_KEYS.githubToken],
      mountToken: env[ENV_KEYS.githubMountToken],
      issueWriteToken: env[ENV_KEYS.githubIssueWriteToken],
    }
  }
  return {
    app: {
      id: env[ENV_KEYS.githubAppId],
      privateKey: env[ENV_KEYS.githubAppPrivateKey]?.replaceAll('\\n', '\n'),
    },
  }
}

function slackSection(env: NodeJS.ProcessEnv) {
  const keys = [
    ENV_KEYS.botToken,
    ENV_KEYS.appToken,
    ENV_KEYS.signingSecret,
    ENV_KEYS.botUserId,
    ENV_KEYS.botName,
  ]
  if (!present(env, keys)) return undefined
  return {
    botToken: env[ENV_KEYS.botToken],
    appToken: env[ENV_KEYS.appToken],
    signingSecret: env[ENV_KEYS.signingSecret],
    botUserId: env[ENV_KEYS.botUserId],
    botName: env[ENV_KEYS.botName],
  }
}

function telegramSection(env: NodeJS.ProcessEnv) {
  const keys = [ENV_KEYS.telegramBotToken, ENV_KEYS.telegramBotUserId, ENV_KEYS.telegramBotName]
  if (!present(env, keys)) return undefined
  return {
    botToken: env[ENV_KEYS.telegramBotToken],
    botUserId: env[ENV_KEYS.telegramBotUserId],
    botName: env[ENV_KEYS.telegramBotName],
  }
}

/** A client section exists as soon as any of its variables is set, so partial setups fail loudly. */
function present(env: NodeJS.ProcessEnv, keys: string[]): boolean {
  return keys.some(key => env[key] !== undefined)
}
