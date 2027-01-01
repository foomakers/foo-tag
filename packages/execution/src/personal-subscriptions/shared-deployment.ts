import { realpath, lstat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { NativeDomainSupervisor } from './native-domain-supervisor.js'
import { DockerNativeBoundary, type DockerNativeBoundaryConfig } from './docker-native-boundary.js'
import type { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import type { PersonalProviderDeployment } from './provider-deployment.js'
import type { MemberNativeTerminal } from './native-claude-terminal.js'
import type { BrokeredCodexHost } from './codex-broker-run.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'

export interface SharedChannelWorkspace {
  readonly teamId: string
  readonly channelId: string
  readonly repo: string
  readonly workspaceDir: string
  readonly workspaceImage: string
}
interface BoundMember {
  readonly owner: PersonalRunOwner
  readonly home: string
}
interface ApprovedRoute {
  readonly binary: string
  readonly model: string
  readonly approvalReference: string
}
interface ClaudeRoute extends ApprovedRoute {
  /** The approved native terminal transport must bind the exact member and home, with no auth material mediated by chat. */
  terminal(binding: BoundMember): Promise<MemberNativeTerminal>
}
interface CodexRoute extends ApprovedRoute {
  readonly appVersion: string
  /** Only an approved hosted SIWC flow. App-server device-code auth and transferred OSS tokens are not a substitute. */
  signIn(binding: BoundMember): BrokeredCodexHost['signIn']
}
export interface SharedProviderConfig {
  readonly privateRoot: string
  readonly channelStateRoot: string
  readonly channels: readonly SharedChannelWorkspace[]
  readonly boundary: Omit<DockerNativeBoundaryConfig, 'localMember' | 'binaries'>
  readonly lifecycle: DockerLifecycle
  readonly claude?: ClaudeRoute
  readonly codex?: CodexRoute
  /** Trusted member-specific eligibility/identity/approval. Never supplied by a chat request. */
  readonly approved: (owner: PersonalRunOwner) => Promise<boolean>
}
function channelKey(teamId: string, channelId: string) {
  return JSON.stringify([teamId, channelId])
}
function overlaps(a: string, b: string) {
  const contains = (parent: string, child: string) => {
    const rel = relative(parent, child)
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
  }
  return contains(a, b) || contains(b, a)
}
async function canonicalDirectory(path: string, privateOwned = false) {
  const stat = await lstat(path)
  if (
    !isAbsolute(path) ||
    (await realpath(path)) !== path ||
    !stat.isDirectory() ||
    (privateOwned && (stat.uid !== process.getuid?.() || stat.mode & 0o077))
  )
    throw Error('Shared provider custody unavailable')
  return { path, dev: stat.dev, ino: stat.ino }
}
async function channelBindings(config: SharedProviderConfig) {
  await canonicalDirectory(config.privateRoot, true)
  await canonicalDirectory(config.channelStateRoot, true)
  const paths = [config.privateRoot, config.channelStateRoot]
  if (overlaps(paths[0]!, paths[1]!)) throw Error('Shared provider roots overlap')
  const channels = new Map<string, SharedChannelWorkspace & { dev: number; ino: number }>()
  for (const entry of config.channels) {
    const key = channelKey(entry.teamId, entry.channelId)
    if (
      channels.has(key) ||
      !/^sha256:[a-f0-9]{64}$/.test(entry.workspaceImage) ||
      paths.some(path => overlaps(path, entry.workspaceDir))
    )
      throw Error('Shared channel workspace overlap/refused')
    const { dev, ino } = await canonicalDirectory(entry.workspaceDir)
    channels.set(key, Object.freeze({ ...entry, dev, ino }))
    paths.push(entry.workspaceDir)
  }
  return channels
}
function bindClaude(route: ClaudeRoute, owner: PersonalRunOwner) {
  return async (binding: BoundMember) => {
    if (!samePersonalRun(binding.owner, owner)) throw Error('Member terminal refused')
    return route.terminal(binding)
  }
}
function bindCodex(route: CodexRoute, owner: PersonalRunOwner) {
  return (binding: BoundMember): BrokeredCodexHost['signIn'] =>
    (request, signal) => {
      if (
        !samePersonalRun(binding.owner, owner) ||
        !samePersonalRun(request, owner) ||
        signal.aborted
      )
        return Promise.resolve(undefined)
      return route.signIn(binding)(request, signal)
    }
}
function sharedWorkspace(channels: Awaited<ReturnType<typeof channelBindings>>) {
  return async (teamId: string, channelId: string, repo?: string) => {
    const entry = channels.get(channelKey(teamId, channelId))
    if (!entry || (repo !== undefined && repo !== entry.repo)) return undefined
    const current = await canonicalDirectory(entry.workspaceDir)
    return current.dev === entry.dev && current.ino === entry.ino ? entry : undefined
  }
}
interface SharedPrepare {
  readonly workspace: ReturnType<typeof sharedWorkspace>
  readonly approved: (owner: PersonalRunOwner) => Promise<boolean>
  readonly claude?: ClaudeRoute
  readonly codex?: CodexRoute
}
function prepareShared({
  workspace,
  approved,
  claude,
  codex,
}: SharedPrepare): PersonalProviderDeployment['prepare'] {
  return async (owner, signal) => {
    if (signal.aborted || !(await approved(owner))) return undefined
    const entry = await workspace(owner.teamId, owner.channelId)
    if (!entry || signal.aborted) return undefined
    const common = {
      owner,
      relayNode: '/usr/local/bin/node',
      workspaceDir: entry.workspaceDir,
      workspaceImage: entry.workspaceImage,
    }
    if (owner.provider === 'claude-code' && claude)
      return {
        ...common,
        provider: 'claude-code',
        binary: claude.binary,
        model: claude.model,
        terminal: bindClaude(claude, owner),
      }
    if (owner.provider === 'codex' && codex)
      return {
        ...common,
        provider: 'codex',
        binary: codex.binary,
        model: codex.model,
        appVersion: codex.appVersion,
        signIn: bindCodex(codex, owner),
      }
    return undefined
  }
}
function sharedRoutes(config: SharedProviderConfig) {
  const claude = config.claude && Object.freeze({ ...config.claude })
  const codex = config.codex && Object.freeze({ ...config.codex })
  for (const provider of [claude, codex])
    if (provider && !provider.approvalReference.trim())
      throw Error('Shared provider approval missing')
  const approvedProviders = Object.freeze([
    ...(claude ? ['claude-code' as const] : []),
    ...(codex ? ['codex' as const] : []),
  ])
  const boundary = new DockerNativeBoundary({
    ...config.boundary,
    binaries: {
      ...(claude && { 'claude-code': claude.binary }),
      ...(codex && { codex: codex.binary }),
    },
  })
  return { claude, codex, approvedProviders, boundary }
}

/** Single shared trusted controller, private ephemeral member grant, never a member's host shell. */
export async function sharedPersonalDeployment(config: SharedProviderConfig) {
  const channels = await channelBindings(config)
  const { claude, codex, approvedProviders, boundary } = sharedRoutes(config)
  const workspace = sharedWorkspace(channels)
  const approved = async (owner: PersonalRunOwner) =>
    approvedProviders.includes(owner.provider) &&
    !!(await workspace(owner.teamId, owner.channelId)) &&
    (await config.approved(owner))
  const deployment: PersonalProviderDeployment = {
    supervisor: new NativeDomainSupervisor(config.privateRoot, boundary),
    lifecycle: config.lifecycle,
    approvedProviders,
    providerApproved: approved,
    prepare: prepareShared({
      workspace,
      approved,
      ...(claude && { claude }),
      ...(codex && { codex }),
    }),
  }
  return {
    deployment,
    workspace: async (teamId: string, channelId: string, repo: string) =>
      (await workspace(teamId, channelId, repo))?.workspaceDir,
  }
}
