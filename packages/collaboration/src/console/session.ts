import { createHash, randomBytes } from 'node:crypto'
import type { ConsoleIdentityStore, ConsoleUser } from '@learnn/shared'

const HOUR_MS = 3_600_000

/** The cookie token and its expiry (epoch ms). */
export interface OpenedSession {
  token: string
  expiresAt: number
}

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex')

export async function openSession(
  store: ConsoleIdentityStore,
  userId: string,
  { now, sessionHours }: { now: number; sessionHours: number },
): Promise<OpenedSession> {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = now + sessionHours * HOUR_MS
  await store.createSession({ tokenHash: hashOf(token), userId, expiresAt })
  return { token, expiresAt }
}

/** The signed-in user; undefined when the token is missing, unknown or expired. */
export async function resolveSession(
  store: ConsoleIdentityStore,
  token: string | undefined,
  now: number,
): Promise<ConsoleUser | undefined> {
  return token ? store.findSessionUser(hashOf(token), now) : undefined
}

/** End this session only. */
export function signOut(store: ConsoleIdentityStore, token: string): Promise<void> {
  return store.deleteSession(hashOf(token))
}
