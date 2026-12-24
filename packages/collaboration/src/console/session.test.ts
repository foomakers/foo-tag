import { createHash } from 'node:crypto'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { openSession, resolveSession, signOut } from './session.js'

const HOUR = 3_600_000
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }

async function fixture() {
  const store = openSqliteStorage().ports.collaboration.consoleIdentity
  await store.recordUser(ada)
  const session = await openSession(store, ada.id, { now: 1_000, sessionHours: 8 })
  return { store, session }
}

describe('console session', () => {
  it('resolves to its user until it expires, sessionHours after sign-in', async () => {
    const { store, session } = await fixture()
    const end = 1_000 + 8 * HOUR
    expect(session.expiresAt).toBe(end)
    expect(await resolveSession(store, session.token, end - 1)).toEqual(ada)
    expect(await resolveSession(store, session.token, end)).toBeUndefined()
  })

  it('refuses unknown, empty and missing tokens', async () => {
    const { store } = await fixture()
    for (const token of ['unknown', '', undefined])
      expect(await resolveSession(store, token, 1_000)).toBeUndefined()
  })

  it('ends on the server at sign-out, leaving other sessions of the user', async () => {
    const { store, session } = await fixture()
    const other = await openSession(store, ada.id, { now: 1_000, sessionHours: 8 })
    await signOut(store, session.token)
    expect(await resolveSession(store, session.token, 1_000)).toBeUndefined()
    expect(await resolveSession(store, other.token, 1_000)).toEqual(ada)
  })

  it('hands out a random 256-bit token and stores only its SHA-256 hash', async () => {
    const { store, session } = await fixture()
    const other = await openSession(store, ada.id, { now: 1_000, sessionHours: 8 })
    expect(other.token).not.toBe(session.token)
    expect(Buffer.from(session.token, 'base64url')).toHaveLength(32)
    expect(await store.findSessionUser(session.token, 1_000)).toBeUndefined()
    const hash = createHash('sha256').update(session.token).digest('hex')
    expect(await store.findSessionUser(hash, 1_000)).toEqual(ada)
  })
})
