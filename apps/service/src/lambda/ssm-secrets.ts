import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { isSecretRef, isSlackSecretRef, type SecretStore } from '@learnn/shared'

/** Env var carrying the path the console-managed keys live under. */
export const KEYS_PATH_ENV = 'KEYS_PATH'

const ABSENT = new Set(['ParameterNotFound', 'ParameterVersionNotFound'])

/** An AWS message can quote the rejected value: only the error's name leaves. */
const failure = (action: string, error: unknown) =>
  new Error(`key ${action} failed: ${(error as { name?: string }).name ?? 'unknown'}`)

/**
 * One SecureString per key under `path` (ADR-018). A reference pins the parameter version, so a
 * replacement takes effect only when its reference is saved.
 */
export function ssmKeys(path: string, client: SSMClient = new SSMClient({})): SecretStore {
  return {
    put: async (name, value) => {
      const { Version } = await client
        .send(
          new PutParameterCommand({
            Name: `${path}/${name}`,
            Value: value,
            Type: 'SecureString',
            Overwrite: true,
          }),
        )
        .catch(error => {
          throw failure('write', error)
        })
      return `${name}:${Version}`
    },
    get: async ref => {
      if (!isSecretRef(ref) && !isSlackSecretRef(ref)) return undefined
      try {
        const out = await client.send(
          new GetParameterCommand({ Name: `${path}/${ref}`, WithDecryption: true }),
        )
        return out.Parameter?.Value
      } catch (error) {
        if (ABSENT.has((error as { name?: string }).name ?? '')) return undefined
        throw failure('read', error)
      }
    },
  }
}
