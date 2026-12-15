import { lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

/**
 * Sandbox-provider configuration (ADR-004). The sandbox provider is chosen by
 * configuration globally and can be overridden per channel. Validate Docker
 * settings only when the bound channel uses Docker.
 */
export const SANDBOX_PROVIDERS = ['managed-agents', 'docker-pi'] as const

export const sandboxProviderSchema = z.enum(SANDBOX_PROVIDERS)
export type SandboxProviderName = z.infer<typeof sandboxProviderSchema>

/**
 * Global provider plus an optional per-channel override map. A channel absent
 * from the map falls back to the global value (precedence is resolved by the
 * execution context's resolver). An invalid or missing value fails closed at
 * validation with a clear error (ADR-003) — no job starts on bad config.
 */
export const sandboxConfigSchema = z.object({
  provider: sandboxProviderSchema,
  channelOverrides: z.record(z.string().min(1), sandboxProviderSchema).default({}),
})

export type SandboxConfig = z.infer<typeof sandboxConfigSchema>

const dockerPiEnv = z.object({
  PI_IMAGE: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][^\s]*$/, 'expected a Docker image reference'),
  PI_CREDENTIAL_PROXY_SOCKET: z
    .string()
    .trim()
    .refine(
      path =>
        isAbsolute(path) &&
        !path.includes(':') &&
        !path.includes('docker.sock') &&
        lstatSync(path, { throwIfNoEntry: false })?.isSocket(),
      'expected an absolute path to the credential proxy Unix socket',
    ),
})

/** Only the channel's effective Docker provider needs these host settings. */
export function loadDockerPiConfig(env: NodeJS.ProcessEnv = process.env) {
  const { PI_IMAGE, PI_CREDENTIAL_PROXY_SOCKET } = dockerPiEnv.parse(env)
  return { image: PI_IMAGE, credentialProxySocket: PI_CREDENTIAL_PROXY_SOCKET }
}

const ENV_KEYS = {
  provider: 'SANDBOX_PROVIDER',
  channelOverrides: 'SANDBOX_CHANNEL_PROVIDERS',
} as const

/**
 * Parse the per-channel override env value, a JSON object mapping channel id to
 * provider name (e.g. `{"C123":"docker-pi"}`). Unset ⇒ no overrides. Malformed
 * JSON fails closed as a validation error rather than being silently ignored.
 */
function parseChannelOverrides(raw: string | undefined): unknown {
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    throw new z.ZodError([
      {
        code: 'custom',
        path: ['channelOverrides'],
        message: `invalid ${ENV_KEYS.channelOverrides}: not valid JSON`,
      },
    ])
  }
}

/**
 * Build and validate the sandbox configuration from an environment map. Invalid
 * or missing values raise a ZodError with a clear path; the caller fails closed
 * (no job starts).
 */
export function loadSandboxConfig(env: NodeJS.ProcessEnv = process.env): SandboxConfig {
  return sandboxConfigSchema.parse({
    provider: env[ENV_KEYS.provider],
    channelOverrides: parseChannelOverrides(env[ENV_KEYS.channelOverrides]),
  })
}
