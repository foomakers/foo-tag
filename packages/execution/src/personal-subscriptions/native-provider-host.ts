import type { BrokeredClaudeTerminal } from './claude-broker-run.js'
import type { PrivateClaudeTerminal } from './claude-sign-in.js'
import type { BrokeredCodexHost } from './codex-broker-run.js'
import type { PersonalRunOwner } from './workspace-broker.js'
import { readPrivateBinaryVersion, spawnPrivateNativeProcess } from './private-child.js'

interface VerifiedNativeDomain {
  readonly owner: PersonalRunOwner
  readonly binary: string
  readonly home: string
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
  login: PrivateClaudeTerminal,
): BrokeredClaudeTerminal {
  return {
    owner: Object.freeze({ ...domain.owner }),
    privateHome: domain.home,
    async version(signal) {
      await requireDomain(domain, signal)
      return readPrivateBinaryVersion({ ...domain, provider: 'claude-code', signal })
    },
    async authenticate(args, signal) {
      await requireDomain(domain, signal)
      return login.authenticate(args, signal)
    },
    async status(args, signal) {
      await requireDomain(domain, signal)
      return login.status(args, signal)
    },
    logout: args => login.logout(args),
    dispose: () => login.dispose(),
    async launch(args, prompt, signal) {
      await requireDomain(domain, signal)
      return spawnPrivateNativeProcess({ ...domain, provider: 'claude-code', args, prompt, signal })
    },
  }
}

/** The caller supplies the officially approved member-owned sign-in path and owned-home destruction. */
export function nativeCodexHost(
  domain: VerifiedNativeDomain,
  signIn: BrokeredCodexHost['signIn'],
  dispose: BrokeredCodexHost['dispose'],
): BrokeredCodexHost {
  return {
    owner: Object.freeze({ ...domain.owner }),
    privateHome: domain.home,
    async version(signal) {
      await requireDomain(domain, signal)
      return readPrivateBinaryVersion({ ...domain, provider: 'codex', signal })
    },
    async signIn(owner, signal) {
      await requireDomain(domain, signal)
      return signIn(owner, signal)
    },
    async launch(args, env, signal) {
      await requireDomain(domain, signal)
      return spawnPrivateNativeProcess({
        ...domain,
        provider: 'codex',
        args,
        codexToken: env.ACCESS_TOKEN,
        signal,
      })
    },
    dispose,
  }
}
