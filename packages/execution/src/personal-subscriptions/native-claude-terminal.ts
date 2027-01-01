import { nativeClaudeTerminal } from './native-provider-host.js'
import type { PrivateNativeDomainLease } from './native-domain-supervisor.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'

/** An infrastructure-authenticated native terminal channel for direct login. */
export interface MemberNativeTerminal {
  readonly owner: PersonalRunOwner
  readonly home: string
  readonly binary: string
  /** The member interacts directly with the unmodified `claude auth login` process. */
  login(signal: AbortSignal): Promise<boolean>
}

function exactArgs(actual: readonly string[], expected: readonly string[]) {
  return actual.length === expected.length && actual.every((arg, index) => arg === expected[index])
}

async function nativeCommand(
  lease: PrivateNativeDomainLease,
  binary: string,
  args: readonly string[],
  signal: AbortSignal,
) {
  if (!(await lease.verifyIsolation(signal))) throw new Error('Private provider domain unavailable')
  const process = await lease.launch({
    binary,
    home: lease.home,
    provider: 'claude-code',
    args,
    signal,
  })
  process.close()
  let text = ''
  try {
    for await (const line of process.lines) {
      if (text.length + line.length > 16_384) throw new Error('Private native output refused')
      text += line + '\n'
    }
    return { status: await process.wait(), text }
  } finally {
    await process.terminate()
  }
}

function authenticationStatus(text: string, home: string) {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!value || typeof value !== 'object') return undefined
  const { configDirectory, loggedIn, authMethod, apiProvider } = value as Record<string, unknown>
  if (configDirectory !== home) return undefined
  // Only the authentication method is relevant. Never return account/profile material.
  return { loggedIn, authMethod, apiProvider }
}

/** Concrete status/logout implementation; native login itself stays with the member terminal. */
export function supervisedClaudeTerminal(
  lease: PrivateNativeDomainLease,
  binary: string,
  terminal: MemberNativeTerminal,
  relayNode?: string,
) {
  const check = () => {
    if (
      !samePersonalRun(lease.owner, terminal.owner) ||
      lease.home !== terminal.home ||
      binary !== terminal.binary
    )
      throw new Error('Private native member terminal refused')
  }
  check()
  return nativeClaudeTerminal(
    {
      owner: lease.owner,
      binary,
      home: lease.home,
      ...(relayNode && { relayNode }),
      verifyIsolation: lease.verifyIsolation,
      launch: lease.launch,
    },
    {
      owner: lease.owner,
      privateHome: lease.home,
      async authenticate(args, signal) {
        check()
        if (!exactArgs(args, ['auth', 'login'])) return false
        return terminal.login(signal)
      },
      async status(args, signal) {
        check()
        if (!exactArgs(args, ['auth', 'status'])) return undefined
        const result = await nativeCommand(lease, binary, args, signal)
        if (result.status !== 0) return undefined
        return authenticationStatus(result.text, lease.home)
      },
      async logout(args) {
        check()
        if (!exactArgs(args, ['auth', 'logout'])) return false
        const signal = AbortSignal.timeout(15_000)
        return (await nativeCommand(lease, binary, args, signal)).status === 0
      },
      dispose: lease.dispose,
    },
  )
}
