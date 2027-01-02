import { DockerNativeBoundary, type DockerNativeBoundaryConfig } from './docker-native-boundary.js'
import { NativeDomainSupervisor } from './native-domain-supervisor.js'
import { openLocalCodexBrowser } from './member-local-browser.js'
import { codexLoopbackSignIn } from './codex-loopback.js'
import {
  localMemberMatches,
  ownedLocalTerminal,
  type LocalMemberIdentity,
} from './member-local-terminal.js'
import type { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import type { MemberNativeTerminal } from './native-claude-terminal.js'
import type { BrokeredCodexHost } from './codex-broker-run.js'
import type { PersonalProviderDeployment } from './provider-deployment.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'

interface MemberProvider {
  readonly model: string
  readonly binary: string
}
interface MemberCodex extends MemberProvider {
  readonly appVersion: string
  /** Stable installation identity for this approved dedicated device. */
  readonly hostId: string
}
export interface MemberOwnedDeploymentConfig {
  readonly member: LocalMemberIdentity
  readonly privateRoot: string
  readonly boundary: Omit<DockerNativeBoundaryConfig, 'localMember' | 'binaries'>
  readonly lifecycle: DockerLifecycle
  readonly claude?: MemberProvider
  readonly codex?: MemberCodex
  /** Trusted provisioned approval, checked per run. Absence of approval is not opt-in. */
  readonly providerApproved: (owner: PersonalRunOwner) => Promise<boolean>
  readonly workspace: (
    owner: PersonalRunOwner,
    signal: AbortSignal,
  ) => Promise<
    | {
        readonly workspaceDir: string
        readonly workspaceImage: string
      }
    | undefined
  >
}

type Approved = (owner: PersonalRunOwner) => Promise<boolean>
type Binding = { readonly owner: PersonalRunOwner; readonly home: string }
function localClaudeTerminal(
  claude: MemberProvider,
  owner: PersonalRunOwner,
  boundary: DockerNativeBoundary,
  approved: Approved,
) {
  return async (binding: Binding): Promise<MemberNativeTerminal> => {
    if (!samePersonalRun(owner, binding.owner)) throw Error('Private member binding refused')
    return Object.freeze({
      ...binding,
      binary: claude.binary,
      async login(active: AbortSignal) {
        if (!(await approved(owner)) || active.aborted) return false
        return boundary.loginMemberClaude(owner, binding.home, active)
      },
    })
  }
}
function localCodexSignIn(
  codex: MemberCodex,
  member: LocalMemberIdentity,
  owner: PersonalRunOwner,
  approved: Approved,
) {
  return (binding: Binding): BrokeredCodexHost['signIn'] =>
    async (request, active) => {
      if (
        !samePersonalRun(owner, binding.owner) ||
        !samePersonalRun(owner, request) ||
        !ownedLocalTerminal(member) ||
        !(await approved(request)) ||
        active.aborted
      )
        return undefined
      return codexLoopbackSignIn({
        hostId: codex.hostId,
        openBrowser: url => openLocalCodexBrowser(member, url, active),
        fetch: globalThis.fetch,
        signal: active,
      })
    }
}
interface LocalPrepare {
  readonly member: LocalMemberIdentity
  readonly boundary: DockerNativeBoundary
  readonly claude?: MemberProvider
  readonly codex?: MemberCodex
  readonly approved: Approved
  readonly workspace: MemberOwnedDeploymentConfig['workspace']
}
function prepareMember({
  member,
  boundary,
  claude,
  codex,
  approved,
  workspace,
}: LocalPrepare): PersonalProviderDeployment['prepare'] {
  const ready = async (owner: PersonalRunOwner, signal: AbortSignal) =>
    !signal.aborted && ownedLocalTerminal(member) && (await approved(owner)) && !signal.aborted
  return async (owner, signal) => {
    if (!(await ready(owner, signal))) return undefined
    const resolved = await workspace(owner, signal)
    if (!resolved || !(await ready(owner, signal))) return undefined
    if (owner.provider === 'claude-code' && claude)
      return {
        ...resolved,
        owner,
        relayNode: '/usr/local/bin/node',
        provider: 'claude-code',
        binary: claude.binary,
        model: claude.model,
        terminal: localClaudeTerminal(claude, owner, boundary, approved),
      }
    if (owner.provider === 'codex' && codex)
      return {
        ...resolved,
        owner,
        relayNode: '/usr/local/bin/node',
        provider: 'codex',
        binary: codex.binary,
        model: codex.model,
        appVersion: codex.appVersion,
        signIn: localCodexSignIn(codex, member, owner, approved),
      }
    return undefined
  }
}

/** Candidate composition for a dedicated member-owned Linux machine with an actual OS terminal.
 * Never install it on the existing shared service runner. The normal service has no registration.
 */
export function memberOwnedPersonalDeployment(
  config: MemberOwnedDeploymentConfig,
): PersonalProviderDeployment {
  const member = Object.freeze({ ...config.member })
  const claude = config.claude && Object.freeze({ ...config.claude })
  const codex = config.codex && Object.freeze({ ...config.codex })
  const approval = config.providerApproved
  const boundary = new DockerNativeBoundary({
    ...config.boundary,
    localMember: member,
    binaries: {
      ...(claude && { 'claude-code': claude.binary }),
      ...(codex && { codex: codex.binary }),
    },
  })
  const approvedProviders = Object.freeze([
    ...(claude ? ['claude-code' as const] : []),
    ...(codex ? ['codex' as const] : []),
  ])
  const approved = async (owner: PersonalRunOwner) =>
    localMemberMatches(member, owner) &&
    approvedProviders.includes(owner.provider) &&
    (await approval(owner)) &&
    localMemberMatches(member, owner)
  return {
    supervisor: new NativeDomainSupervisor(config.privateRoot, boundary),
    lifecycle: config.lifecycle,
    approvedProviders,
    providerApproved: approved,
    prepare: prepareMember({
      member,
      boundary,
      ...(claude && { claude }),
      ...(codex && { codex }),
      approved,
      workspace: config.workspace,
    }),
  }
}
