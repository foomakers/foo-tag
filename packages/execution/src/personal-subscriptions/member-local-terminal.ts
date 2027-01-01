import { fstatSync } from 'node:fs'
import { isatty } from 'node:tty'
import type { PersonalRunOwner } from './workspace-broker.js'

/** Provisioned by the owner of a dedicated member machine, never from a channel request. */
export interface LocalMemberIdentity {
  readonly uid: number
  readonly teamId: string
  readonly userId: string
  readonly accountId: string
}

export function localMemberMatches(member: LocalMemberIdentity, owner: PersonalRunOwner) {
  return (
    process.platform === 'linux' &&
    member.uid > 0 &&
    process.getuid?.() === member.uid &&
    process.geteuid?.() === member.uid &&
    member.teamId === owner.teamId &&
    member.userId === owner.userId &&
    member.accountId === owner.accountId
  )
}

/** Require a real OS-owned terminal rather than accepting input/output via HTTP, Slack or pipes. */
export function ownedLocalTerminal(member: LocalMemberIdentity) {
  try {
    const terminal = (fd: number) => {
      if (!isatty(fd)) throw Error('Private terminal unavailable')
      return fstatSync(fd, { bigint: true })
    }
    const input = terminal(0)
    return [input, terminal(1), terminal(2)].every(
      stat =>
        stat.isCharacterDevice() &&
        stat.uid === BigInt(member.uid) &&
        (stat.mode & 0o077n) === 0n &&
        stat.dev === input.dev &&
        stat.ino === input.ino &&
        stat.rdev === input.rdev,
    )
  } catch {
    return false
  }
}
