import { z } from 'zod'

/** How long a read key may be reused: a worker gets a new key within this time. */
export const SECRET_TTL_MS = 60_000

/** `<owner>/<id>:<version>`: names a console-managed key, never holds it. */
export const secretRefSchema = z.string().regex(/^(provider|connector)\/[a-z0-9-]{1,32}:[1-9]\d*$/)

/** The GitHub App key: apart from {@link secretRefSchema}, so no provider or Connector can name it. */
export const githubAppRefSchema = z.string().regex(/^github-app\/[a-z0-9]{1,32}:[1-9]\d*$/)

/** The last 4 characters of a key. */
export const keyHintSchema = z.string().length(4)

export const isSecretRef = (ref: string): boolean => secretRefSchema.safeParse(ref).success

/** The Slack secrets have their own shape: a Connector must never name one. */
export const isSlackSecretRef = (ref: string): boolean =>
  /^slack\/(bot-token|signing-secret):[1-9]\d*$/.test(ref)

export const isGitHubAppRef = (ref: string): boolean => githubAppRefSchema.safeParse(ref).success

/** Console-managed keys, outside the store (ADR-018). */
export interface SecretStore {
  /**
   * Stores a new version of `name` and returns its reference. Earlier references keep reading
   * their own value, so the previous key stays in use until the new reference is saved.
   */
  put(name: string, value: string): Promise<string>
  /** `undefined` when the reference names nothing. */
  get(ref: string): Promise<string | undefined>
  /** Deletes a GitHub App key; any other reference, or one that names nothing, is a no-op. */
  delete(ref: string): Promise<void>
}

/** A key typed by an admin, trimmed. */
export const newKeySchema = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]{8,4096}$/)

/** The only part of a key that is ever stored or shown. */
export const keyHint = (key: string): string => key.slice(-4)

/** Reuses a found key for {@link SECRET_TTL_MS}; a miss or a failure is asked again. */
export function cachedSecrets(
  source: Pick<SecretStore, 'get'>,
  now: () => number = Date.now,
): Pick<SecretStore, 'get'> {
  const found = new Map<string, { value: string; at: number }>()
  return {
    get: async ref => {
      const hit = found.get(ref)
      if (hit && now() - hit.at < SECRET_TTL_MS) return hit.value
      const at = now()
      const value = await source.get(ref)
      if (value === undefined) found.delete(ref)
      else found.set(ref, { value, at })
      return value
    },
  }
}
