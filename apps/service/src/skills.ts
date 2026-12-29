import { boundRepo, presentPatch, type AllowlistStore } from '@learnn/collaboration'
import { tmpdir } from 'node:os'
import {
  createConnectorProxy,
  createDockerPiFactory,
  createEgressProxy,
  createModelProxy,
  type ConnectorsFor,
  createProviderResolver,
  DockerLifecycle,
  type DockerPiProviderDeps,
  gitWorkspace,
  loadSkillSnapshot,
  ManagedAgentsSandboxProvider,
  type PatchService,
  NodeDockerRuntime,
  resolveProviderName,
  RunTracker,
  type SkillSet,
} from '@learnn/execution'
import {
  createBudget,
  endSandbox,
  readQueuedJobs,
  restoreRefusals,
  SandboxSkillExecutor,
  startSkillAdmission,
  type SkillCommandDeps,
  type SkillExecutor,
} from '@learnn/session'
import {
  loadDockerPiConfig,
  loadPatchConfig,
  loadSandboxConfig,
  type AppConfig,
  type Logger,
  type ConversationPublisher,
  type SecretStore,
  type StoragePorts,
} from '@learnn/shared'
import { channelSkills } from './channel-skills.js'
import { managedAgentsSdk, sandboxAnthropic } from './sandbox.js'
import { archiveOutput, objectStoreFromEnv } from './sandbox-result.js'
import { cloneUrlFor, githubTokensFor, type GitHubSource } from './github-access.js'
import { modelRoutes, openCodeGoRoute } from './provider-access.js'
import { repositoriesReader } from './repositories.js'

export interface SkillRuntime {
  /** A function defers loading: an unavailable checkout must not disable read-only replies. */
  skills: SkillSet | (() => Promise<SkillSet>)
  executor: SkillExecutor
  publishSkill?: SkillCommandDeps['publishSkill']
}

const MODEL_LEASE_TTL_MS = 24 * 60 * 60 * 1000

const recordStopped =
  ({ execution }: StoragePorts, logger: Logger) =>
  (conversation: string, sandboxId: string) =>
    void endSandbox(execution.threadSandboxes, conversation, sandboxId).catch((err: unknown) =>
      logger.error({ event: 'sandbox.stop.unrecorded', sandboxId, err }, 'stop not recorded'),
    )

const connectorProxy = (connectors: ConnectorsFor | undefined) =>
  createConnectorProxy({
    socketRoot: tmpdir(),
    ttlMs: MODEL_LEASE_TTL_MS,
    ...(connectors && { connectors }),
  })

const egressProxy = ({ execution }: StoragePorts, logger: Logger) =>
  createEgressProxy({ socketRoot: tmpdir(), denials: execution.egressDenials, logger })

type DockerMount = Pick<DockerPiProviderDeps, 'resolveMount' | 'copyPlugins' | 'onLeftOut'> & {
  workspace: ReturnType<typeof gitWorkspace>
}

interface DockerFactoryDeps {
  ports: StoragePorts
  logger: Logger
  secrets?: Pick<SecretStore, 'get'> | undefined
  openCodeGoTransport?: typeof fetch | undefined
  settlementDir?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  connectors?: ConnectorsFor | undefined
  publisher?: Pick<ConversationPublisher, 'publishInThread'> | undefined
}

export function patchService(
  { ports, publisher, env = process.env }: Pick<DockerFactoryDeps, 'ports' | 'publisher' | 'env'>,
  store = objectStoreFromEnv(env),
): PatchService {
  return {
    ...loadPatchConfig(env),
    patches: ports.execution.patches,
    integrity: ports.integrity,
    store,
    async report({ channelId, threadTs }, outcome) {
      if (!publisher) throw new Error('Patch publisher unavailable')
      await publisher.publishInThread({ channelId, threadTs, text: presentPatch(outcome) })
    },
  }
}

/** docker-pi on this host. The service is the model proxy: every key stays here (ADR-005). */
export function dockerFactory(
  config: AppConfig,
  deps: DockerFactoryDeps,
  docker: ReturnType<typeof loadDockerPiConfig>,
  mount: DockerMount,
) {
  const { ports, logger, secrets, env = process.env } = deps
  const { workspace, ...mounts } = mount
  const { model, apiKey } = sandboxAnthropic(config)
  const store = objectStoreFromEnv(env)
  return createDockerPiFactory({
    lifecycle: new DockerLifecycle(new NodeDockerRuntime(undefined, env['DB_PATH'])),
    agents: ports.config,
    image: docker.image,
    modelProxy: createModelProxy({
      audit: ports.execution.modelAudit,
      budget: createBudget({ store: ports.session, logger }),
      socketRoot: tmpdir(),
      settlementDir: deps.settlementDir,
      model,
      provider: 'anthropic',
      apiKey,
      routes: modelRoutes(config, ports.config, secrets),
      openCodeGo: openCodeGoRoute(ports.config, secrets, deps.openCodeGoTransport),
      ttlMs: MODEL_LEASE_TTL_MS,
    }),
    ...mounts,
    prepareWorkspace: (repo, sha) =>
      workspace(repo, sha).catch(() => {
        throw new Error('Cannot prepare the skill workspace')
      }),
    connectorProxy: connectorProxy(deps.connectors),
    egressProxy: egressProxy(ports, logger),
    settle: archiveOutput(ports.integrity, store),
    patches: patchService(deps, store),
    onStopped: recordStopped(ports, logger),
  })
}

async function repositoryRuntime(
  config: AppConfig,
  deps: Pick<StartCommandsDeps, 'ports' | 'logger' | 'publisher'>,
  { channelId, repo: boundRepoName }: { channelId: string; repo: string },
  tokens: GitHubSource,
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
        patches: patchService(deps),
        cloud: { store: deps.ports.config, logger: deps.logger },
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

const NO_SKILLS: SkillSet = { runnable: [], errors: [] }
export const UNBOUND: SkillRuntime = {
  skills: NO_SKILLS,
  executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
}

/** A function is asked for every repository of a channel; it must supply `publishSkill`. */
export type RuntimeOption = SkillRuntime | ((channelId: string, repo: string) => SkillRuntime)

type RuntimeFor = (channelId: string, repo: string) => SkillRuntime

/** Without `runtime`, only the bindings' own repositories are cloned, at start. */
async function runtimesFor(
  config: AppConfig,
  deps: Pick<StartCommandsDeps, 'ports' | 'logger' | 'publisher'>,
  runtime: RuntimeOption | undefined,
  tokens: GitHubSource,
): Promise<RuntimeFor> {
  const runtimes = new Map<string, SkillRuntime>()
  const keyOf = (channelId: string, repo: string) => JSON.stringify([channelId, repo])
  const resolve = (channelId: string, repo: string) =>
    typeof runtime === 'function' ? runtime(channelId, repo) : runtime
  for (const { channelId, repo } of config.channels) {
    if (repo === undefined) continue
    runtimes.set(
      keyOf(channelId, repo),
      resolve(channelId, repo) ??
        (await repositoryRuntime(config, deps, { channelId, repo }, tokens)),
    )
  }
  return (channelId, repo) => {
    const key = keyOf(channelId, repo)
    const known = runtimes.get(key) ?? resolve(channelId, repo) ?? UNBOUND
    runtimes.set(key, known)
    return known
  }
}

/** The set loaded last for each runtime; a queued job needs no reload. */
function catalogue() {
  const latest = new Map<SkillRuntime, SkillSet>()
  const load = async (runtime: SkillRuntime) => {
    const { skills } = runtime
    const set = typeof skills === 'function' ? await skills() : skills
    latest.set(runtime, set)
    return set
  }
  return { load, known: async (runtime: SkillRuntime) => latest.get(runtime) ?? load(runtime) }
}

type StartCommandsDeps = {
  config: AppConfig
  ports: StoragePorts
  /** Host directory for run resources (the database's directory). */
  dataDir: string
  publisher: ConversationPublisher
  logger: Logger
  tracker?: RunTracker
  githubTokens?: GitHubSource
  allowlist?: Pick<AllowlistStore, 'isAllowed'>
} & Pick<SkillCommandDeps, 'timings' | 'activity'>

/** A coordinator-only deployment may omit the provider. Never silently strand a backlog. */
async function withoutProvider(store: StoragePorts['session']): Promise<boolean> {
  if (process.env['SANDBOX_PROVIDER'] !== undefined) return false
  const queued = await readQueuedJobs(store, true)
  return queued.available && queued.value === 0
}

/** Each result is published by the runtime of its own repository, when any publishes. */
function publicationFor(
  { channels }: AppConfig,
  runtime: RuntimeOption | undefined,
  runtimeFor: RuntimeFor,
): SkillCommandDeps['publishSkill'] {
  const publishes =
    typeof runtime === 'function' ||
    channels.some(c => c.repo && runtimeFor(c.channelId, c.repo).publishSkill)
  if (!publishes) return undefined
  return async (ctx, invocation, ...rest) =>
    runtimeFor(ctx.channelId, invocation.repo).publishSkill?.(ctx, invocation, ...rest)
}

/**
 * A run uses the skills, sandbox and publication of its own repository, which must be one of the
 * channel's now. `runtime` overrides the repository runtimes: one shared instance, or a resolver.
 */
export async function startCommands(deps: StartCommandsDeps, runtime?: RuntimeOption) {
  const { config, ports } = deps
  const tracker = deps.tracker ?? new RunTracker()
  const store = ports.session
  if (!runtime && (await withoutProvider(store))) {
    await restoreRefusals({ ...deps, store })
    return { tracker }
  }
  const tokens = deps.githubTokens ?? githubTokensFor(config)
  const runtimeFor = await runtimesFor(config, deps, runtime, tokens)
  const repositories = repositoriesReader(config, ports.config)
  const { load, known } = catalogue()
  const withPlugins = channelSkills(ports.config)
  const allowedRuntime = async (channelId: string, repo: string) =>
    (await repositories(channelId)).allowed.includes(repo) ? runtimeFor(channelId, repo) : UNBOUND
  const executor: SkillExecutor = {
    run: async (invocation, ctx, started) => {
      const { executor } = await allowedRuntime(invocation.channelId, invocation.repo)
      return executor.run(invocation, ctx, started)
    },
  }
  const publishSkill = publicationFor(config, runtime, runtimeFor)
  const admission = await startSkillAdmission({
    ...deps,
    store,
    connectorState: ports.connectors.state,
    channels: config.channels,
    repositories,
    tracker,
    skills: async (channelId, repo) =>
      withPlugins(channelId, await known(runtimeFor(channelId, repo))),
    executor,
    ...(publishSkill && { publishSkill }),
    limits: config.admission,
    botName: config.channel.botName,
  })
  const commandsFor = (channelId: string) => ({
    skills: async (repo = boundRepo(config, channelId) ?? '') => {
      const runtime = await allowedRuntime(channelId, repo)
      const own = await load(runtime)
      return runtime === UNBOUND ? own : withPlugins(channelId, own)
    },
    executor,
    admission,
    ...(publishSkill && { publishSkill }),
  })
  return { tracker, commandsFor, commands: commandsFor(config.channels[0]?.channelId ?? '') }
}
