import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import {
  beginCodexRunExchange,
  type CodexRegistration,
  type LocalMemberIdentity,
  type PersonalRunOwner,
} from '@learnn/execution'

const helper = fileURLToPath(new URL('../../src/runner/personal-terminal.py', import.meta.url))
const identityKey = (owner: Pick<PersonalRunOwner, 'teamId' | 'userId'>) =>
  JSON.stringify([owner.teamId, owner.userId])

export function registeredPersonalMember<Member extends LocalMemberIdentity>(
  members: readonly Member[],
  provider: PersonalRunOwner['provider'],
) {
  const registered = new Map<string, Member>()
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
    return owner.provider === provider && member?.accountId === owner.accountId ? member : undefined
  }
}

export function memberTerminalIdentity(members: readonly LocalMemberIdentity[]) {
  const select = registeredPersonalMember(members, 'claude-code')
  return (owner: PersonalRunOwner) => select(owner)?.uid
}

const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent' }

function memberHelper(
  command: 'broker' | 'broker-codex',
  value: string,
  uid: number,
  owner: PersonalRunOwner,
) {
  return [
    '-I',
    helper,
    command,
    value,
    String(uid),
    String(process.getgid!()),
    owner.teamId,
    owner.channelId,
    owner.runId,
  ]
}

/** Only the kernel descriptor crosses the member socket. Native I/O stays on the member's SSH PTY. */
export function sharedMemberTerminal(uidFor: ReturnType<typeof memberTerminalIdentity>) {
  return (owner: PersonalRunOwner, id: string) => {
    const uid = uidFor(owner)
    if (process.platform !== 'linux' || uid === undefined || uid === process.getuid?.())
      throw Error('Member terminal refused')
    return spawn('/usr/bin/python3', memberHelper('broker', id, uid, owner), {
      env,
      stdio: 'ignore',
    })
  }
}

/** Accept only an exact, authenticated SSH run's one-use OAuth code. */
export function sharedCodexSignIn(
  select: (
    owner: PersonalRunOwner,
  ) => (LocalMemberIdentity & { readonly registration: CodexRegistration }) | undefined,
  hostId: string,
  send: typeof fetch = fetch,
) {
  return async (owner: PersonalRunOwner, signal: AbortSignal) => {
    const member = select(owner)
    if (process.platform !== 'linux' || !member || signal.aborted) return undefined
    const exchange = beginCodexRunExchange({
      hostId,
      registration: member.registration,
      fetch: send,
    })
    const challenge = [exchange.nonce, exchange.codeChallenge, hostId].join(' ')
    const child = spawn(
      '/usr/bin/python3',
      memberHelper('broker-codex', challenge, member.uid, owner),
      { env, stdio: ['pipe', 'pipe', 'ignore'], signal },
    )
    child.stdin.on('error', () => undefined)
    const closed = once(child, 'close').then(
      ([code]) => code === 0,
      () => false,
    )
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const input = lines[Symbol.asyncIterator]()
    let grant: Awaited<ReturnType<ReturnType<typeof beginCodexRunExchange>['complete']>>
    try {
      const result = await input.next()
      if (!result.done) grant = await exchange.complete(result.value, signal)
      child.stdin.end(grant && !signal.aborted ? '1' : '0')
      return await settleTransfer(grant, closed, signal)
    } finally {
      lines.close()
      child.kill()
    }
  }
}

async function settleTransfer(
  grant: Awaited<ReturnType<ReturnType<typeof beginCodexRunExchange>['complete']>>,
  accepted: Promise<boolean>,
  signal: AbortSignal,
) {
  if ((await accepted) && !signal.aborted) return grant
  if (grant && (await grant.disconnect()) !== 'revoked')
    throw Error('ChatGPT sign-in cleanup unconfirmed')
  return undefined
}
