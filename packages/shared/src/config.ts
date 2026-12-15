import { z } from 'zod'

export const slackUserIdSchema = z
  .string()
  .trim()
  .regex(/^[UW][A-Z0-9]+$/)
const seedIds = z.array(slackUserIdSchema).default([])

/**
 * Validated application configuration. Bot identity (name and mention handle) and
 * the channel binding are configuration — nothing hard-codes a name (PRD rule 10).
 */
export const DEFAULT_MIN_DISK_BYTES = 1024 ** 3
export const DEFAULT_MIN_MEMORY_BYTES = 512 * 1024 ** 2

const admissionBytes = z
  .union([z.number(), z.string().trim().min(1)])
  .pipe(z.coerce.number<string | number>().int().nonnegative())

const channelBindingSchema = z.object({
  channelId: z.string().min(1),
  repo: z.string().min(1),
  allowlist: seedIds,
  admins: seedIds,
  /** Issue tracker of this binding's repository; unset falls back to the global `tracker`. */
  tracker: z.enum(['github', 'linear']).optional(),
})
export type ChannelBinding = z.infer<typeof channelBindingSchema>

const usesLinear = (c: {
  tracker?: string | undefined
  channels: ReadonlyArray<{ tracker?: string | undefined }>
}) => c.tracker === 'linear' || c.channels.some(b => b.tracker === 'linear')

export const configSchema = z
  .object({
    slack: z.object({
      botToken: z.string().min(1),
      appToken: z.string().min(1),
      signingSecret: z.string().min(1),
      /** The bot's Slack user id; a mention arrives as the markup `<@botUserId>`. */
      botUserId: z.string().min(1),
      /** Human-facing mention handle / display name, used in presentation. */
      botName: z.string().min(1),
    }),
    anthropic: z.object({
      apiKey: z.string().min(1),
      model: z.string().min(1),
    }),
    /** Channel↔repository bindings: each channel serves exactly one repository. Zero ⇒ acts nowhere. */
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
    /** GitHub PM-tool access; the token stays in the service environment. */
    github: z.object({
      token: z.string().min(1).optional(),
    }),
    dbPath: z.string().min(1),
    /** Admission thresholds: a job is refused (visibly) when free disk/memory is below them. */
    admission: z
      .object({
        minDiskBytes: admissionBytes.default(DEFAULT_MIN_DISK_BYTES),
        minMemoryBytes: admissionBytes.default(DEFAULT_MIN_MEMORY_BYTES),
      })
      .default({ minDiskBytes: DEFAULT_MIN_DISK_BYTES, minMemoryBytes: DEFAULT_MIN_MEMORY_BYTES }),
    /** Slack user IDs allowed to run skills and issue stop/resume in the bound channel. */
    commandAllowlist: z.array(z.string()).default([]),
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
  .refine(config => !usesLinear(config) || config.linear?.teamKey !== undefined, {
    message: 'LINEAR_TEAM_KEY is required when the tracker is linear',
    path: ['linear', 'teamKey'],
  })
  .refine(config => !usesLinear(config) || config.linear?.token !== undefined, {
    message: 'LINEAR_API_TOKEN is required when the tracker is linear',
    path: ['linear', 'token'],
  })

export type AppConfig = z.infer<typeof configSchema>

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
      `LEARNN_TAG_TRACKER=${env} contradicts the repo declaration (${declared}); fix one of them`,
    )
  return declared ?? env
}

const ENV_KEYS = {
  botToken: 'SLACK_BOT_TOKEN',
  appToken: 'SLACK_APP_TOKEN',
  signingSecret: 'SLACK_SIGNING_SECRET',
  botUserId: 'SLACK_BOT_USER_ID',
  botName: 'SLACK_BOT_NAME',
  anthropicApiKey: 'ANTHROPIC_API_KEY',
  anthropicModel: 'ANTHROPIC_MODEL',
  channels: 'LEARNN_TAG_CHANNELS',
  channelId: 'LEARNN_TAG_CHANNEL_ID',
  repo: 'LEARNN_TAG_REPO',
  allowlist: 'LEARNN_TAG_ALLOWLIST',
  admins: 'LEARNN_TAG_ADMINS',
  githubToken: 'GITHUB_TOKEN',
  tracker: 'LEARNN_TAG_TRACKER',
  linearToken: 'LINEAR_API_TOKEN',
  linearTeamKey: 'LINEAR_TEAM_KEY',
  dbPath: 'DB_PATH',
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

/**
 * Bindings come from `LEARNN_TAG_CHANNELS` (a JSON array of bindings); without it the
 * legacy single-binding variables define at most one. Bad JSON fails with a clear message.
 */
function loadBindings(env: NodeJS.ProcessEnv): unknown[] {
  const raw = env[ENV_KEYS.channels]?.trim()
  if (raw) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`${ENV_KEYS.channels} must be a JSON array of channel bindings`)
    }
    if (!Array.isArray(parsed))
      throw new Error(`${ENV_KEYS.channels} must be a JSON array of channel bindings`)
    return parsed
  }
  const legacy = [ENV_KEYS.channelId, ENV_KEYS.repo].some(key => env[key] !== undefined)
  if (!legacy) return []
  return [
    {
      channelId: env[ENV_KEYS.channelId],
      repo: env[ENV_KEYS.repo],
      allowlist: splitIds(env[ENV_KEYS.allowlist]),
      admins: splitIds(env[ENV_KEYS.admins]),
    },
  ]
}

/**
 * Build the config object from an environment map, then validate it with the
 * schema. Invalid or missing values raise a ZodError with a clear path.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  declaredTracker?: 'github' | 'linear',
): AppConfig {
  return configSchema.parse({
    slack: {
      botToken: env[ENV_KEYS.botToken],
      appToken: env[ENV_KEYS.appToken],
      signingSecret: env[ENV_KEYS.signingSecret],
      botUserId: env[ENV_KEYS.botUserId],
      botName: env[ENV_KEYS.botName],
    },
    anthropic: {
      apiKey: env[ENV_KEYS.anthropicApiKey],
      model: env[ENV_KEYS.anthropicModel],
    },
    channels: loadBindings(env),
    github: {
      token: env[ENV_KEYS.githubToken],
    },
    tracker: effectiveTracker(env[ENV_KEYS.tracker], declaredTracker),
    linear: { token: env[ENV_KEYS.linearToken], teamKey: env[ENV_KEYS.linearTeamKey] },
    dbPath: env[ENV_KEYS.dbPath],
    admission: {
      minDiskBytes: env[ENV_KEYS.minDiskBytes],
      minMemoryBytes: env[ENV_KEYS.minMemoryBytes],
    },
    commandAllowlist: parseList(env[ENV_KEYS.commandAllowlist]),
  })
}
