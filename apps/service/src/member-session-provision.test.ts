import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDb, collaborationStore } from '@learnn/storage-sqlite'
import { expect, it } from 'vitest'
import { provisionMemberPolicy } from './member-session-provision.js'

it('reads the actual bidirectional linkage and allowlist and replaces the template generation; refuses revocation or a different account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ft-provision-'))
  const path = join(dir, 'db.sqlite'),
    template = join(dir, 'template.json')
  const db = openDb(path)
  try {
    collaborationStore(db)
    db.prepare(
      'INSERT INTO identity_links(team_id,user_id,generation,account_id,account_email) VALUES(?,?,?,?,?)',
    ).run('t', 'u', 7, 'a', 'a@example.test')
    db.prepare('INSERT INTO allowlist(channel_id,slack_user_id,is_allowed) VALUES(?,?,?)').run(
      'c',
      'u',
      1,
    )
    const image = 'sha256:' + 'a'.repeat(64)
    const policy = {
      version: 1,
      enabled: true,
      topology: 'member-owned-local',
      expiresAt: Date.now() + 60_000,
      identity: {
        uid: 501,
        teamId: 't',
        userId: 'u',
        accountId: 'a',
        channelId: 'c',
        generation: 0,
      },
      privateRoot: '/private/member',
      workspaceDir: '/repo',
      workspaceImage: image,
      providers: {
        'claude-code': {
          binary: '/bin/claude',
          image,
          model: 'synthetic',
          approvalReference: 'fixture-only',
          hosts: ['probe.invalid'],
        },
      },
    }
    await writeFile(template, JSON.stringify(policy))
    expect((await provisionMemberPolicy(path, template)).identity.generation).toBe(7)
    await writeFile(
      template,
      JSON.stringify({ ...policy, identity: { ...policy.identity, accountId: 'wrong' } }),
    )
    await expect(provisionMemberPolicy(path, template)).rejects.toThrow(
      'Member identity not verified',
    )
    await writeFile(template, JSON.stringify(policy))
    db.prepare('DELETE FROM allowlist WHERE channel_id=? AND slack_user_id=?').run('c', 'u')
    await expect(provisionMemberPolicy(path, template)).rejects.toThrow(
      'Member identity not verified',
    )
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
