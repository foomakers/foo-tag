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
