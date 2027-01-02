import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { LocalMemberIdentity, PersonalRunOwner } from '@learnn/execution'

const helper = fileURLToPath(new URL('../../src/runner/personal-terminal.py', import.meta.url))
const identityKey = (owner: Pick<PersonalRunOwner, 'teamId' | 'userId'>) =>
  JSON.stringify([owner.teamId, owner.userId])

export function memberTerminalIdentity(members: readonly LocalMemberIdentity[]) {
  const registered = new Map<string, LocalMemberIdentity>()
  const uids = new Set<number>()
  for (const member of members) {
    const key = identityKey(member)
    if (registered.has(key) || uids.has(member.uid) || member.uid === process.getuid?.())
      throw Error('Member terminal policy refused')
    registered.set(key, Object.freeze({ ...member }))
    uids.add(member.uid)
  }
  return (owner: PersonalRunOwner) => {
    const member = registered.get(identityKey(owner))
    return owner.provider === 'claude-code' && member?.accountId === owner.accountId
      ? member.uid
      : undefined
  }
}

/** Only the kernel descriptor crosses the member socket. Native I/O stays on the member's SSH PTY. */
export function sharedMemberTerminal(uidFor: ReturnType<typeof memberTerminalIdentity>) {
  return (owner: PersonalRunOwner, id: string) => {
    const uid = uidFor(owner)
    if (process.platform !== 'linux' || uid === undefined || uid === process.getuid?.())
      throw Error('Member terminal refused')
    return spawn(
      '/usr/bin/python3',
      [
        '-I',
        helper,
        'broker',
        id,
        String(uid),
        String(process.getgid!()),
        owner.teamId,
        owner.channelId,
        owner.runId,
      ],
      {
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent' },
        stdio: 'ignore',
      },
    )
  }
}
