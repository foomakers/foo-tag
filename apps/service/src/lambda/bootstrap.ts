import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { loadConfig, seedFromConfig, type AppConfig, type StoragePorts } from '@learnn/shared'
import { openDynamoPorts } from '@learnn/storage-dynamodb'

/** Env var carrying the SSM parameter *name* (never its value). */
export const PARAMETER_ENV = 'ENV_PARAMETER'

export interface SecretReader {
  read(name: string): Promise<string | undefined>
}

export interface Bootstrapped {
  config: AppConfig
  ports: StoragePorts
  /** Function environment merged with the SSM secrets. */
  env: Record<string, string | undefined>
}

export interface BootstrapDeps {
  env: Record<string, string | undefined>
  secrets: SecretReader
  openPorts?: (env: Record<string, string | undefined>) => Promise<StoragePorts>
  /** Default true. The ingress passes false: unsigned traffic must never reach a write (ADR-011). */
  seed?: boolean
}

/** SecureString read with decryption; an absent parameter reads as `undefined`. */
export function ssmSecrets(client: SSMClient = new SSMClient({})): SecretReader {
  return {
    read: async name => {
      try {
        const out = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }))
        return out.Parameter?.Value
      } catch (error) {
        if ((error as { name?: string }).name === 'ParameterNotFound') return undefined
        throw error
      }
    },
  }
}

function parseSecrets(raw: string, name: string): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  const entries =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : null
  if (!entries || entries.some(([, v]) => typeof v !== 'string'))
    throw new Error(`SSM parameter "${name}" must be a JSON object of strings`)
  return Object.fromEntries(entries) as Record<string, string>
}

/**
 * Cold-start init, memoized per container: secrets from SSM (never from the template or the
 * function environment), the config they describe, DynamoDB ports, and the idempotent config
 * seed (ADR-010). A failure is not memoized, so the next invocation retries.
 */
export function createBootstrap(deps: BootstrapDeps): () => Promise<Bootstrapped> {
  let memo: Promise<Bootstrapped> | undefined
  const init = async (): Promise<Bootstrapped> => {
    const name = deps.env[PARAMETER_ENV]
    if (!name) throw new Error(`${PARAMETER_ENV} is not set`)
    const raw = await deps.secrets.read(name)
    if (raw === undefined) throw new Error(`SSM parameter "${name}" not found`)
    // DB_PATH only names the scratch dir: storage is DynamoDB.
    const env = { DB_PATH: '/tmp/foo-tag.db', ...deps.env, ...parseSecrets(raw, name) }
    const config = loadConfig(env)
    const ports = await (deps.openPorts ?? openDynamoPorts)(env)
    if (deps.seed !== false) await seedFromConfig(ports.config, config)
    return { config, ports, env }
  }
  return () => {
    const attempt = (memo ??= init())
    attempt.catch(() => {
      if (memo === attempt) memo = undefined
    })
    return attempt
  }
}
