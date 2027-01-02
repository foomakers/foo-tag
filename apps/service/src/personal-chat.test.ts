import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { expect, it, vi } from 'vitest'
import { routePersonalMessage } from './personal-chat.js'
import { MemoryPersonalRevocations } from './runner/personal-revocations.js'
import type { PersonalRequest } from './runner/personal-request.js'
const event = {
  teamId: 'T',
  channelId: 'C',
  eventId: 'E',
  userId: 'U',
  text: 'personal codex test',
  ts: '1',
  addressed: true,
}
it('consumes disabled personal commands and protects exclusive personal channels from paid fallback, with idempotent handoff', async () => {
  const db = openTestDb()
  try {
    const ports = sqlitePorts(db),
      publisher = { publishInThread: vi.fn(async () => {}) },
      ack = vi.fn(),
      base = { publisher, integrity: ports.integrity, known: async () => true }
    expect(await routePersonalMessage(base, event, ack)).toBe(true)
    expect(publisher.publishInThread.mock.calls[0]?.[0]).toMatchObject({
      text: expect.stringContaining('No paid fallback'),
    })
    expect(await routePersonalMessage(base, { ...event, text: 'ordinary' }, ack)).toBe(false)
    db.prepare(
      'INSERT INTO identity_links(team_id,user_id,generation,account_id,account_email) VALUES(?,?,?,?,?)',
    ).run('T', 'U', 1, 'A', 'a@example.test')
    db.prepare('INSERT INTO allowlist(channel_id,slack_user_id,is_allowed) VALUES(?,?,?)').run(
      'C',
      'U',
      1,
    )
    const enqueue = vi.fn(async (_request: PersonalRequest) => true),
      revocations = new MemoryPersonalRevocations()
    let enabled = false
    const deps = {
      ...base,
      personal: {
        stores: ports.collaboration,
        revocations,
        repositories: async () => ({ allowed: ['org/repo'], defaultRepo: 'org/repo' }),
        channelEnabled: async () => enabled,
        approved: async () => true,
        enqueue,
      },
    }
    await routePersonalMessage(deps, { ...event, eventId: 'E2' }, ack)
    expect(enqueue).not.toHaveBeenCalled()
    enabled = true
    expect(
      await routePersonalMessage(deps, { ...event, eventId: 'E3', text: 'ordinary' }, ack),
    ).toBe(true)
    expect(enqueue).not.toHaveBeenCalled()
    const command = { ...event, eventId: 'E4' }
    await routePersonalMessage(deps, command, ack)
    await routePersonalMessage(deps, command, ack)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(publisher.publishInThread.mock.lastCall?.[0]).toMatchObject({
      text: expect.stringContaining(`T C ${enqueue.mock.lastCall?.[0].id}`),
    })
    const revoke = { ...event, eventId: 'E5', text: 'personal revoke codex' }
    await routePersonalMessage(deps, revoke, ack)
    const epoch = await revocations.epoch({ user: { teamId: 'T', userId: 'U' }, provider: 'codex' })
    await routePersonalMessage(deps, revoke, ack)
    expect(await revocations.epoch({ user: { teamId: 'T', userId: 'U' }, provider: 'codex' })).toBe(
      epoch,
    )
    const claude = { ...event, eventId: 'E6', text: 'personal claude-code test' }
    await routePersonalMessage(deps, claude, ack)
    const runId = enqueue.mock.lastCall?.[0].id
    expect(runId).toMatch(/^[a-f0-9]{64}$/)
    expect(publisher.publishInThread.mock.lastCall?.[0]).toMatchObject({
      text: expect.stringContaining(`claude T C ${runId}`),
    })
    expect(publisher.publishInThread.mock.lastCall?.[0]).toMatchObject({
      text: expect.stringContaining('private runner terminal'),
    })
  } finally {
    db.close()
  }
})
