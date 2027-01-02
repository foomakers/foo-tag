import type { BrokeredClaudeTerminal } from './claude-broker-run.js'
import type { PrivateClaudeTerminal } from './claude-sign-in.js'
import type { BrokeredCodexHost } from './codex-broker-run.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'
import { readPrivateBinaryVersion, type NativeProcessLauncher } from './private-child.js'

interface VerifiedNativeDomain {
  readonly owner: PersonalRunOwner
  readonly binary: string
  readonly home: string
  readonly relayNode?: string
  readonly launch: NativeProcessLauncher
  /** Trusted supervisor checks actual provider process custody and approved egress. No settings switch. */
  readonly verifyIsolation: (signal: AbortSignal) => Promise<boolean>
}

async function requireDomain(domain: VerifiedNativeDomain, signal: AbortSignal) {
  if (signal.aborted || !(await domain.verifyIsolation(signal)) || signal.aborted)
    throw new Error('Private provider domain unavailable')
}

/** Combine the reviewed private native login terminal with a hermetic, direct CLI launch. */
export function nativeClaudeTerminal(
  domain: VerifiedNativeDomain,
  login: PrivateClaudeTerminal & { readonly owner: PersonalRunOwner; readonly privateHome: string },
): BrokeredClaudeTerminal {
  const bound = { ...domain, owner: Object.freeze({ ...domain.owner }) }
  const checkBinding = () => {
    if (!samePersonalRun(bound.owner, login.owner) || bound.home !== login.privateHome)
      throw new Error('Private native terminal binding refused')
  }
  checkBinding()
  return {
    owner: bound.owner,
    privateHome: bound.home,
    ...(bound.relayNode && { relayNode: bound.relayNode }),
    async version(signal) {
      await requireDomain(bound, signal)
      checkBinding()
      return readPrivateBinaryVersion({ ...bound, provider: 'claude-code', signal }, bound.launch)
    },
    async authenticate(args, signal) {
      await requireDomain(bound, signal)
      checkBinding()
      return login.authenticate(args, signal)
    },
    async status(args, signal) {
      await requireDomain(bound, signal)
      checkBinding()
      return login.status(args, signal)
    },
    logout: args => {
      checkBinding()
      return login.logout(args)
    },
    dispose: () => {
      checkBinding()
      return login.dispose()
    },
    async launch(args, prompt, signal) {
      await requireDomain(bound, signal)
      checkBinding()
      return bound.launch({ ...bound, provider: 'claude-code', args, prompt, signal })
    },
  }
}

/** The caller supplies the officially approved member-owned sign-in path and owned-home destruction. */
export function nativeCodexHost(
  domain: VerifiedNativeDomain,
  signIn: BrokeredCodexHost['signIn'],
  dispose: BrokeredCodexHost['dispose'],
): BrokeredCodexHost {
  const bound = { ...domain, owner: Object.freeze({ ...domain.owner }) }
  return {
    owner: bound.owner,
    privateHome: bound.home,
    ...(bound.relayNode && { relayNode: bound.relayNode }),
    async version(signal) {
      await requireDomain(bound, signal)
      return readPrivateBinaryVersion({ ...bound, provider: 'codex', signal }, bound.launch)
    },
    async signIn(owner, signal) {
      await requireDomain(bound, signal)
      if (!samePersonalRun(bound.owner, owner))
        throw new Error('Private native host binding refused')
      return signIn(bound.owner, signal)
    },
    async launch(args, env, signal) {
      await requireDomain(bound, signal)
      return bound.launch({
        ...bound,
        provider: 'codex',
        args,
        codexToken: env.ACCESS_TOKEN,
        signal,
      })
    },
    dispose,
  }
}
