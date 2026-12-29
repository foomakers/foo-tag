import type { ConsoleIdentityStore, ConsoleSession, ConsoleUser } from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

export class DynamoConsoleIdentity implements ConsoleIdentityStore {
  constructor(private readonly t: Table) {}

  async recordUser(user: ConsoleUser): Promise<void> {
    await this.t.put({ pk: P.consoleUsers, sk: user.id, ...user }, 'attribute_not_exists(pk)')
  }

  /** `ttl` (epoch seconds, rounded up) only lets DynamoDB clean up; expiry is checked on read. */
  async createSession({ tokenHash, userId, expiresAt }: ConsoleSession): Promise<void> {
    await this.t.put({
      pk: P.consoleSessions,
      sk: tokenHash,
      userId,
      expiresAt,
      ttl: Math.ceil(expiresAt / 1000),
    })
  }

  async findSessionUser(tokenHash: string, now: number): Promise<ConsoleUser | undefined> {
    const s = await this.t.get(P.consoleSessions, tokenHash)
    if (!s || (s['expiresAt'] as number) <= now) return undefined
    const u = await this.t.get(P.consoleUsers, s['userId'] as string)
    return u && { id: u['id'] as string, email: u['email'] as string, name: u['name'] as string }
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.t.delete(P.consoleSessions, tokenHash)
  }
}
