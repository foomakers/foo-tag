import { realpath } from 'node:fs/promises'
import { buildCreateArgs, type DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { openClaudeBrokeredRun } from './claude-broker-run.js'
import { openCodexBrokeredRun, type BrokeredCodexHost } from './codex-broker-run.js'
import { supervisedClaudeTerminal, type MemberNativeTerminal } from './native-claude-terminal.js'
import {
  type NativeDomainSupervisor,
  type PrivateNativeDomainLease,
} from './native-domain-supervisor.js'
import { nativeCodexHost } from './native-provider-host.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'

interface NativeRunInputs {
  readonly owner: PersonalRunOwner
  readonly workspaceDir: string
  readonly workspaceImage: string
  readonly binary: string
  readonly model: string
  readonly relayNode?: string
}

type MemberDomainBinding = Readonly<Pick<PrivateNativeDomainLease, 'owner' | 'home'>>

type PreparedNativeRun = NativeRunInputs &
  (
    | {
        readonly provider: 'claude-code'
        readonly terminal: (binding: MemberDomainBinding) => Promise<MemberNativeTerminal>
      }
    | {
        readonly provider: 'codex'
        readonly appVersion: string
        readonly signIn: (binding: MemberDomainBinding) => BrokeredCodexHost['signIn']
      }
  )

/** Trusted host integration only: the deployment must be separately approved, not a request or setting. */
export interface PersonalProviderDeployment {
  readonly supervisor: NativeDomainSupervisor
  readonly lifecycle: DockerLifecycle
  readonly approvedProviders: readonly PersonalRunOwner['provider'][]
  providerApproved(owner: PersonalRunOwner): Promise<boolean>
  /** Resolves the authenticated member's already-provisioned workspace and native terminal route. */
  prepare(owner: PersonalRunOwner, signal: AbortSignal): Promise<PreparedNativeRun | undefined>
}

type ApprovedOwner = (owner: PersonalRunOwner) => Promise<boolean>
type Workspace = { workspaceDir: string; image: string; trustedHome: string }
type OpenedRun = NonNullable<Awaited<ReturnType<typeof openClaudeBrokeredRun>>>

function approvalFor(
  deployment: PersonalProviderDeployment,
  owner: PersonalRunOwner,
): ApprovedOwner {
  return async scope =>
    samePersonalRun(owner, scope) &&
    deployment.approvedProviders.includes(owner.provider) &&
    (await deployment.providerApproved(owner))
}

async function approvedPreparation(
  deployment: PersonalProviderDeployment,
  owner: PersonalRunOwner,
  signal: AbortSignal,
  approved: ApprovedOwner,
) {
  if (signal.aborted || !(await approved(owner)) || signal.aborted) return undefined
  const prepared = await deployment.prepare(owner, signal)
  if (
    !prepared ||
    !samePersonalRun(prepared.owner, owner) ||
    prepared.provider !== owner.provider ||
    signal.aborted
  )
    return undefined
  const workspaceDir = await realpath(prepared.workspaceDir)
  return workspaceDir === prepared.workspaceDir ? Object.freeze({ ...prepared, owner }) : undefined
}

function workspaceFor(prepared: PreparedNativeRun, lease: PrivateNativeDomainLease): Workspace {
  // A Unix-domain relay must fit the portable sockaddr_un path (including its terminator).
  if (Buffer.byteLength(lease.home + '/mcp-XXXXXX/broker.sock') > 103)
    throw new Error('Private relay path unavailable')
  const workspace = {
    workspaceDir: prepared.workspaceDir,
    image: prepared.workspaceImage,
    trustedHome: lease.home,
  }
  // Reject mutable images, path overlaps and unsafe mounts before any native sign-in.
  buildCreateArgs({ ...workspace, purpose: 'personal-workspace', sockets: [], command: ['node'] })
  return workspace
}

interface PreparedContext {
  readonly deployment: PersonalProviderDeployment
  readonly prepared: PreparedNativeRun
  readonly lease: PrivateNativeDomainLease
  readonly signal: AbortSignal
  readonly approved: ApprovedOwner
}

async function deployedRun(
  { deployment, prepared, lease, signal, approved: providerApproved }: PreparedContext,
  workspace: Workspace,
) {
  const { owner } = lease
  const binding = Object.freeze({ owner, home: lease.home })
  const common = {
    owner,
    workspace,
    lifecycle: deployment.lifecycle,
    signal,
    providerApproved,
    model: prepared.model,
  }
  if (prepared.provider === 'claude-code')
    return openClaudeBrokeredRun({
      ...common,
      expiresAt: Date.now() + 60 * 60_000,
      terminal: supervisedClaudeTerminal(
        lease,
        prepared.binary,
        await prepared.terminal(binding),
        prepared.relayNode,
      ),
    })
  return openCodexBrokeredRun({
    ...common,
    version: prepared.appVersion,
    host: nativeCodexHost(
      {
        owner,
        binary: prepared.binary,
        home: lease.home,
        ...(prepared.relayNode && { relayNode: prepared.relayNode }),
        verifyIsolation: lease.verifyIsolation,
        launch: lease.launch,
      },
      prepared.signIn(binding),
      lease.dispose,
    ),
  })
}

function withConfirmedCleanup(run: OpenedRun, lease: PrivateNativeDomainLease) {
  let disconnected: Promise<boolean> | undefined
  return {
    expiresAt: run.expiresAt,
    run: run.run,
    disconnect() {
      disconnected ??= (async () => {
        if (!(await run.disconnect())) return false
        await lease.confirmCleanup()
        return true
      })()
      return disconnected
    },
  }
}

async function openPrepared(context: PreparedContext) {
  const { prepared, lease, signal, approved } = context
  let providerAttempted = false
  try {
    const workspace = workspaceFor(prepared, lease)
    if (
      !(await approved(lease.owner)) ||
      signal.aborted ||
      !(await lease.verifyIsolation(signal))
    ) {
      await lease.confirmCleanup()
      return undefined
    }
    providerAttempted = true
    const run = await deployedRun(context, workspace)
    if (!run) {
      await lease.confirmCleanup()
      return undefined
    }
    return withConfirmedCleanup(run, lease)
  } catch {
    // Always attempt independent custody cleanup; preserve uncertainty rather than accepting another run.
    await (providerAttempted ? lease.dispose() : lease.confirmCleanup()).catch(() => undefined)
    throw new Error('Private native run refused; verify custody cleanup')
  }
}

/** Connect the concrete custody lifecycle and native provider processes to the existing workspace brokers. */
export async function openDeployedPersonalRun(
  deployment: PersonalProviderDeployment,
  request: PersonalRunOwner,
  signal: AbortSignal,
) {
  const owner = Object.freeze({ ...request })
  const approved = approvalFor(deployment, owner)
  const prepared = await approvedPreparation(deployment, owner, signal, approved)
  if (!prepared) return undefined
  const lease = await deployment.supervisor.acquire(owner, prepared.workspaceDir, signal)
  return lease ? openPrepared({ deployment, prepared, lease, signal, approved }) : undefined
}
