import { z } from 'zod'

const required = z.string().trim().min(1)

const consoleConfigSchema = z
  .object({
    CONSOLE_GOOGLE_CLIENT_ID: required,
    CONSOLE_GOOGLE_CLIENT_SECRET: required,
    CONSOLE_COMPANY_DOMAIN: required.toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    CONSOLE_URL: required
      .refine(isHttpsOrigin, 'must be an https origin without a path')
      .transform(url => new URL(url).origin),
    CONSOLE_SESSION_HOURS: z.coerce.number<string>().int().positive().default(8),
  })
  .transform(env => ({
    googleClientId: env.CONSOLE_GOOGLE_CLIENT_ID,
    googleClientSecret: env.CONSOLE_GOOGLE_CLIENT_SECRET,
    companyDomain: env.CONSOLE_COMPANY_DOMAIN,
    url: env.CONSOLE_URL,
    sessionHours: env.CONSOLE_SESSION_HOURS,
  }))

export type ConsoleConfig = z.output<typeof consoleConfigSchema>

/**
 * Web console configuration (ADR-015), apart from `loadConfig` so a console mistake never stops
 * chat. Errors name the variable, never its value.
 */
export function loadConsoleConfig(env: Record<string, string | undefined>): ConsoleConfig {
  return consoleConfigSchema.parse(env)
}

function isHttpsOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false
  const { protocol, href, origin } = new URL(value)
  return protocol === 'https:' && href === `${origin}/`
}

const linkConfigSchema = z
  .object({
    LINK_SIGNING_KEY: z.string().min(32),
    CONSOLE_URL: required
      .refine(isHttpsOrigin, 'must be an https origin without a path')
      .transform(url => new URL(url).origin),
    LINK_TTL_MINUTES: z.coerce.number<string>().int().positive().default(10),
  })
  .transform(env => ({
    signingKey: env.LINK_SIGNING_KEY,
    consoleUrl: env.CONSOLE_URL,
    ttlMs: env.LINK_TTL_MINUTES * 60_000,
  }))

export type LinkConfig = z.output<typeof linkConfigSchema>

/** Chat identity linking (#155). Missing or invalid ⇒ undefined: linking off, chat unaffected. */
export function loadLinkConfig(env: Record<string, string | undefined>): LinkConfig | undefined {
  const parsed = linkConfigSchema.safeParse(env)
  return parsed.success ? parsed.data : undefined
}

const orgAdminsSchema = z.object({
  FOO_TAG_ORG_ADMINS: z
    .string()
    .default('')
    .transform(list =>
      list
        .toLowerCase()
        .split(',')
        .map(email => email.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.email())),
})

/** Emails of the first org admins (#156), lower case. Errors name the variable, never its value. */
export function loadOrgAdmins(env: Record<string, string | undefined>): string[] {
  return orgAdminsSchema.parse(env).FOO_TAG_ORG_ADMINS
}
