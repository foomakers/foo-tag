import type { AllowlistStore } from '@learnn/collaboration'
import type { InstallationTokenProvider } from '@learnn/connectors'
import { tmpdir } from 'node:os'
import {
  createDockerPiFactory,
  createModelProxy,
  createProviderResolver,
  DockerLifecycle,
  gitWorkspace,
  loadSkillSnapshot,
  ManagedAgentsSandboxProvider,
  NodeDockerRuntime,
  resolveProviderName,
  RunTracker,
  type SkillSet,
} from '@learnn/execution'
import {
  createBudget,
  readQueuedJobs,
  restoreRefusals,
  SandboxSkillExecutor,
  startSkillAdmission,
  type SkillCommandDeps,
  type SkillExecutor,
} from '@learnn/session'
import {
  loadDockerPiConfig,
  loadSandboxConfig,
  type AppConfig,
  type Logger,
  type ConversationPublisher,
  type StoragePorts,
} from '@learnn/shared'
import { managedAgentsSdk, sandboxAnthropic } from './sandbox.js'
import { archiveOutput, objectStoreFromEnv } from './sandbox-result.js'
import { cloneUrlFor, githubTokensFor } from './github-access.js'

export interface SkillRuntime {
  /** A function defers loading: an unavailable checkout must not disable read-only replies. */
  skills: SkillSet | (() => Promise<SkillSet>)
  executor: SkillExecutor
  publishSkill?: SkillCommandDeps['publishSkill']
}

const MODEL_LEASE_TTL_MS = 24 * 60 * 60 * 1000

function dockerFactory(
  config: AppConfig,
  { ports, logger }: { ports: StoragePorts; logger: Logger },
  docker: ReturnType<typeof loadDockerPiConfig>,
  mount: {
    resolveMount: Parameters<typeof createDockerPiFactory>[0]['resolveMount']
    workspace: ReturnType<typeof gitWorkspace>
  },
) {
  const { resolveMount, workspace } = mount
  const { model, apiKey } = sandboxAnthropic(config)
  return createDockerPiFactory({
    lifecycle: new DockerLifecycle(new NodeDockerRuntime()),
    image: docker.image,
    modelProxy: createModelProxy({
      audit: ports.execution.modelAudit,
      budget: createBudget({ store: ports.session, logger }),
      socketRoot: tmpdir(),
      model,
      provider: 'anthropic',
      apiKey,
      ttlMs: MODEL_LEASE_TTL_MS,
    }),
    resolveMount,
    prepareWorkspace: (repo, sha) =>
      workspace(repo, sha).catch(() => {
        throw new Error('Cannot prepare the skill workspace')
      }),
    // The model socket is the per-job lease above; this fills the credential role.
    sockets: [
      { hostPath: docker.credentialProxySocket, containerPath: '/run/credential-proxy.sock' },
    ],
    settle: archiveOutput(ports.integrity, objectStoreFromEnv()),
  })
}

async function repositoryRuntime(
  config: AppConfig,
  deps: { ports: StoragePorts; logger: Logger },
  { channelId, repo: boundRepoName }: { channelId: string; repo: string },
  tokens: InstallationTokenProvider,
): Promise<SkillRuntime> {
  const sandbox = loadSandboxConfig()
  const docker =
    resolveProviderName(sandbox, channelId) === 'docker-pi' ? loadDockerPiConfig() : undefined
  const cloneUrl = cloneUrlFor(config, tokens)
  const { skills, commit, branch } = await repositorySnapshot(cloneUrl, boundRepoName)
  const resolveMount = async (repo: string) => {
    if (repo !== boundRepoName) throw new Error('Unbound repository')
    return { commit, skills: skills.runnable.map(skill => skill.path) }
  }
  const workspace = gitWorkspace({ root: tmpdir(), cloneUrl, branch })
  const providers = createProviderResolver(sandbox, {
    'managed-agents': () =>
      new ManagedAgentsSandboxProvider({
        sdk: managedAgentsSdk(config, undefined, tokens),
        resolveMount,
      }),
    ...(docker && {
      'docker-pi': dockerFactory(config, deps, docker, { resolveMount, workspace }),
    }),
  })
  return { skills, executor: new SandboxSkillExecutor(providers.resolve(channelId)) }
}

export async function repositorySnapshot(cloneUrl: ReturnType<typeof cloneUrlFor>, repo: string) {
  try {
    return await loadSkillSnapshot(await cloneUrl(repo))
  } catch {
    throw new Error('Cannot read the bound repository for skills')
  }
}

/** Queued jobs are checked against the latest loaded set; a lazy loader is only awaited to restore a backlog. */
async function knownSkills(
  skills: SkillRuntime['skills'],
  queued: Awaited<ReturnType<typeof readQueuedJobs>>,
): Promise<{ known: SkillSet; load: SkillRuntime['skills'] }> {
  if (typeof skills !== 'function') return { known: skills, load: skills }
  let latest: SkillSet = { runnable: [], errors: [] }
  const load = async () => (latest = await skills())
  if (!queued.available || queued.value > 0) await load()
  return {
    known: {
      get runnable() {
        return latest.runnable
      },
      get errors() {
        return latest.errors
      },
    },
    load,
  }
}

const NO_SKILLS: SkillSet = { runnable: [], errors: [] }
export const UNBOUND: SkillRuntime = {
  skills: NO_SKILLS,
  executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
}

async function bindingRuntimes(
  config: AppConfig,
  deps: { ports: StoragePorts; logger: Logger },
  runtime: SkillRuntime | ((channelId: string) => SkillRuntime) | undefined,
  tokens: InstallationTokenProvider,
): Promise<Map<string, SkillRuntime>> {
  const runtimes = new Map<string, SkillRuntime>()
  for (const { channelId, repo } of config.channels) {
    if (repo === undefined) continue
    runtimes.set(
      channelId,
      typeof runtime === 'function'
        ? runtime(channelId)
        : (runtime ?? (await repositoryRuntime(config, deps, { channelId, repo }, tokens))),
    )
  }
  return runtimes
}

/** Each run and publication goes to the runtime of its own channel. */
function routeByChannel(runtimes: Map<string, SkillRuntime>, publishes: boolean) {
  const runtimeFor = (channelId: string) => runtimes.get(channelId) ?? UNBOUND
  const executor: SkillExecutor = {
    run: (invocation, ctx, started) =>
      runtimeFor(invocation.channelId).executor.run(invocation, ctx, started),
  }
  const routed = publishes || [...runtimes.values()].some(r => r.publishSkill)
  const publishSkill: SkillCommandDeps['publishSkill'] | undefined = routed
    ? async (ctx, ...rest) => runtimeFor(ctx.channelId).publishSkill?.(ctx, ...rest)
    : undefined
  return { executor, publishSkill }
}

async function catalogues(runtimes: Map<string, SkillRuntime>, ports: StoragePorts) {
  const queued = await readQueuedJobs(ports.session, true)
  const entries = new Map<string, Awaited<ReturnType<typeof knownSkills>>>()
  for (const [channelId, { skills }] of runtimes) {
    entries.set(channelId, await knownSkills(skills, queued))
  }
  return entries
}

type StartCommandsDeps = {
  config: AppConfig
  ports: StoragePorts
  /** Host directory for run resources (the database's directory). */
  dataDir: string
  publisher: ConversationPublisher
  logger: Logger
  tracker?: RunTracker
  githubTokens?: InstallationTokenProvider
  allowlist?: Pick<AllowlistStore, 'isAllowed'>
} & Pick<SkillCommandDeps, 'timings' | 'activity'>

/**
 * Each channel binding runs its own repository's skills. `runtime` overrides the repository
 * runtimes: one shared instance, or a per-channel resolver (which must supply `publishSkill`).
 */
export async function startCommands(
  deps: StartCommandsDeps,
  runtime?: SkillRuntime | ((channelId: string) => SkillRuntime),
) {
  const { config, ports } = deps
  const tracker = deps.tracker ?? new RunTracker()
  const store = ports.session
  // A coordinator-only deployment may omit the provider. Never silently strand a backlog.
  if (!runtime && process.env['SANDBOX_PROVIDER'] === undefined) {
    const queued = await readQueuedJobs(store, true)
    if (queued.available && queued.value === 0) {
      await restoreRefusals({ ...deps, store })
      return { tracker }
    }
  }
  const runtimes = await bindingRuntimes(
    config,
    deps,
    runtime,
    deps.githubTokens ?? githubTokensFor(config),
  )
  const routing = routeByChannel(runtimes, typeof runtime === 'function')
  const entries = await catalogues(runtimes, ports)
  const entryFor = (channelId: string) =>
    entries.get(channelId) ?? { known: NO_SKILLS, load: async () => NO_SKILLS }
  const { executor, publishSkill } = routing
  const admission = await startSkillAdmission({
    ...deps,
    store,
    connectorState: ports.connectors.state,
    channels: config.channels,
    tracker,
    skills: channelId => entryFor(channelId).known,
    executor,
    ...(publishSkill && { publishSkill }),
    limits: config.admission,
    botName: config.channel.botName,
  })
  const commandsFor = (channelId: string) => ({
    skills: entryFor(channelId).load,
    executor,
    admission,
    ...(publishSkill && { publishSkill }),
  })
  return { tracker, commandsFor, commands: commandsFor(config.channels[0]?.channelId ?? '') }
}
