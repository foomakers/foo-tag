import { tmpdir } from 'node:os'
import {
  presentBudgetBlock,
  presentPluginSkillsLeftOut,
  presentStartRefused,
} from '@learnn/collaboration'
import {
  gitWorkspace,
  ManagedAgentsSandboxProvider,
  resolveProviderName,
  type Continuation,
  type ReportLeftOut,
  type SandboxProvider,
  type SkillSet,
  type StartJobRequest,
} from '@learnn/execution'
import {
  lockThread,
  managedBudgetBlock,
  sandboxPlanner,
  SandboxSkillExecutor,
  type ConversationRun,
  type ModelSettingsDeps,
  type SandboxPlanner,
  type SkillExecutor,
} from '@learnn/session'
import {
  agentIds,
  loadDockerPiConfig,
  loadSandboxConfig,
  type AgentId,
  type AppConfig,
  type Logger,
  type SecretStore,
  type StoragePorts,
  type ThreadReply,
  type ThreadKey,
} from '@learnn/shared'
import { channelSkills } from './channel-skills.js'
import type { cloneUrlFor, GitHubSource } from './github-access.js'
import { currentProviders } from './provider-access.js'
import { configuredProvider, hasManagedAgents, type ConfiguredProvider } from './sandbox.js'
import { dockerFactory, repositorySnapshot } from './skills.js'

/** Runs pi on another host: a skill, or a request that needs code. */
export interface RunnerHandoff {
  skill: SkillExecutor
  conversation: (run: ConversationRun) => Promise<boolean>
}

export interface SandboxOptions {
  /** The sandbox settings; default `process.env`. Serverless: read from the secrets. */
  env?: NodeJS.ProcessEnv
  /** Serverless: pi runs go to the EC2 runner, so docker-pi is never built here (ADR-012). */
  handoff?: RunnerHandoff
  /** Reads the keys saved in the console; absent on the host, which has no console. */
  secrets?: Pick<SecretStore, 'get'>
  /** Runner state directory for pending model usage. */
  settlementDir?: string
  /** Serverless: runs are read from history and may continue in a later invocation. */
  continuation?: Continuation
  /** Posts what a starting sandbox misses in its thread. */
  tell?: (reply: ThreadReply) => Promise<void>
}

/** What starts a sandbox, for conversations and skills alike. */
export interface SandboxStarts {
  provider: ConfiguredProvider
  planner: SandboxPlanner
  handoff: RunnerHandoff | undefined
}

type Checkout = { commit: string; skills: SkillSet }

/** The allowed models, which providers are on, and the thread store: one view for answers, commands and starts. */
export const modelSettingsFor = (ports: StoragePorts, config: AppConfig): ModelSettingsDeps => ({
  access: currentProviders(ports.config, config),
  threads: ports.collaboration.threadSettings,
  channels: ports.config,
})

/** A thread as the budget names its job. */
export const budgetJob = ({ teamId, channelId, threadTs }: ThreadKey) =>
  `${teamId}/${channelId}/${threadTs}`

/** Managed Agents runs its own model loop: any limit blocks it (budget decision). */
export const managedBlock = async (
  { session }: StoragePorts,
  provider: SandboxProvider,
  runId: string,
) =>
  provider instanceof ManagedAgentsSandboxProvider
    ? managedBudgetBlock(session, runId, 'anthropic')
    : undefined

const notStarted = (notice: string) => ({ status: 'failed' as const, output: '', notice })

/** Plans each skill run when it starts, like a conversation: provider, snapshot, budget, locks. */
export function plannedExecutor(
  { channelId, repo }: { channelId: string; repo: string },
  { provider, planner, handoff, ports }: SandboxStarts & { ports: StoragePorts },
): SkillExecutor {
  const run: SkillExecutor['run'] = async (invocation, ctx, started) => {
    const thread = { teamId: ctx?.teamId ?? '', channelId, threadTs: ctx?.threadTs ?? '' }
    const start = invocation.start ?? (await planner.plan(thread))
    if (!start.ok) return notStarted(presentStartRefused(start.refusal))
    const planned = { ...invocation, start }
    if (start.provider === 'docker-pi' && handoff) return handoff.skill.run(planned, ctx, started)
    const sandbox = provider(channelId, start.provider)
    const block = await managedBlock(ports, sandbox, `${budgetJob(thread)}/skill`)
    if (block) return notStarted(presentBudgetBlock(block))
    return new SandboxSkillExecutor(sandbox).run(planned, ctx, async () => {
      await lockThread(ports.collaboration.threadSettings, {
        ...{ thread, repo, snapshot: start.snapshot },
      })
      await started?.()
    })
  }
  return {
    run: (...args) =>
      run(...args).catch(() => ({ status: 'failed', output: '', reason: 'open_failed' })),
  }
}

/** The repositories a sandbox may mount, and how each is read. */
interface RepositorySource {
  /** Whether any channel may use it: nothing else is ever mounted. */
  isAllowed: (repo: string) => Promise<boolean>
  checkout: (repo: string) => Promise<Checkout>
  cloneUrl: ReturnType<typeof cloneUrlFor>
}

/** Best effort: a sandbox starts even when its thread cannot be told. */
const reportLeftOut =
  (tell: SandboxOptions['tell'], agent: AgentId): ReportLeftOut =>
  async ({ channelId, thread }, skills) => {
    const threadTs = thread?.split('/').at(-1)
    if (!threadTs) return
    const text = presentPluginSkillsLeftOut(skills, agent)
    await tell?.({ channelId, threadTs, text }).catch(() => undefined)
  }

/** The plugin skills a sandbox starts with: those it was handed, else the channel's now. */
const pluginsAt =
  ({ config }: StoragePorts) =>
  async (own: SkillSet, request: StartJobRequest | undefined) => {
    if (!request || request.plugins) return { plugins: request?.plugins }
    const { runnable } = await channelSkills(config)(request.channelId, own)
    return { plugins: runnable.flatMap(s => s.plugin ?? []) }
  }

/** docker-pi on this host. Built when first used. */
function dockerPi(
  { config, logger }: { config: AppConfig; logger: Logger },
  ports: StoragePorts,
  { isAllowed, checkout, cloneUrl }: RepositorySource,
  {
    env = process.env,
    secrets,
    settlementDir,
  }: Pick<SandboxOptions, 'env' | 'secrets' | 'settlementDir'>,
) {
  const resolveMount = async (repo: string) => {
    if (!(await isAllowed(repo))) throw new Error('Unbound repository')
    // The local checkout is of one repository only: any other is read from its clone.
    const { commit, skills } = await checkout(repo).catch(() => repositorySnapshot(cloneUrl, repo))
    return { commit, skills: skills.runnable.map(s => s.path) }
  }
  return () =>
    dockerFactory(config, { ports, logger, secrets, env, settlementDir }, loadDockerPiConfig(env), {
      resolveMount,
      workspace: gitWorkspace({ root: tmpdir(), cloneUrl }),
    })()
}

/** The agents this deployment can run: pi on a runner or on a host with its image and socket. */
function availableAgents({ env = process.env, handoff }: Pick<SandboxOptions, 'env' | 'handoff'>) {
  const hasDocker = () => {
    try {
      return !!loadDockerPiConfig(env)
    } catch {
      return false
    }
  }
  return agentIds.filter(id =>
    id === 'managed-agents' ? hasManagedAgents(env) : handoff || hasDocker(),
  )
}

const plannerFor = (
  config: AppConfig,
  ports: StoragePorts,
  o: Pick<SandboxOptions, 'env' | 'handoff'>,
): SandboxPlanner =>
  sandboxPlanner({
    ...modelSettingsFor(ports, config),
    environments: ports.config,
    agents: () => availableAgents(o),
    legacy: channelId => resolveProviderName(loadSandboxConfig(o.env), channelId),
  })

/** The start of every sandbox of this process, over the repositories' checkouts. */
export function sandboxStarts(
  { config, logger }: { config: AppConfig; logger: Logger },
  ports: StoragePorts,
  source: RepositorySource,
  o: SandboxOptions & { githubTokens: GitHubSource },
): SandboxStarts {
  const { env, continuation, handoff, githubTokens: tokens } = o
  const docker = handoff ? undefined : dockerPi({ config, logger }, ports, source, o)
  const pluginsOf = pluginsAt(ports)
  const mount = async (repo: string, request?: StartJobRequest) => {
    if (!(await source.isAllowed(repo))) return null
    const { commit, skills } = await source.checkout(repo)
    const own = { commit, skills: skills.runnable.map(s => s.name) }
    return { ...own, ...(await pluginsOf(skills, request)) }
  }
  const onLeftOut = reportLeftOut(o.tell, 'managed-agents')
  const options = { continuation, tokens, env, docker, onLeftOut }
  const provider = configuredProvider(config, mount, options)
  for (const { channelId, repo } of config.channels) {
    if (repo === undefined) continue
    try {
      provider(channelId)
    } catch {
      // Later routes retry; read-only replies never depend on the sandbox.
      logger.error({ event: 'sandbox.unavailable', channelId }, 'Configured sandbox unavailable')
    }
  }
  return { provider, planner: plannerFor(config, ports, o), handoff }
}

/** How thread commands and the pipeline reach the sandboxes. */
export function sandboxControls({ provider, planner, handoff }: SandboxStarts) {
  // The provider that owns the job: its thread may use another one than the channel.
  const owner = (jobId: string, channelId: string) => provider.ownerOf(jobId) ?? provider(channelId)
  return {
    provider: {
      stop: async (jobId: string, channelId: string) => owner(jobId, channelId).stop(jobId),
      result: async (jobId: string, channelId: string) => owner(jobId, channelId).result(jobId),
    },
    planStart: planner.plan,
    providerOf: planner.providerOf,
    ...(handoff && { handOff: handoff.conversation }),
    managed: provider.managed,
  }
}
