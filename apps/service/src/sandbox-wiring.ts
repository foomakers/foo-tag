import { tmpdir } from 'node:os'
import {
  presentBudgetBlock,
  presentPluginSkillsLeftOut,
  presentSkillUnavailable,
  presentStartRefused,
} from '@learnn/collaboration'
import {
  gitWorkspace,
  isClaudeCodeActive,
  type ConnectorsFor,
  ManagedAgentsSandboxProvider,
  pluginCopy,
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
import { environmentAccess } from './environments.js'
import type { cloneUrlFor, GitHubSource } from './github-access.js'
import { pluginFiles } from './plugin-sync.js'
import { configuredProvider, hasManagedAgents, type ConfiguredProvider } from './sandbox.js'
import { dockerFactory, patchService, repositorySnapshot } from './skills.js'

/** Runs pi on another host: a skill, or a request that needs code. */
export interface RunnerHandoff {
  skill: SkillExecutor
  conversation: (run: ConversationRun) => Promise<boolean>
  /** Stops what the runner has for the thread, a waiting sandbox included. */
  stop: (thread: ThreadKey) => Promise<void>
}

export interface SandboxOptions {
  /** The sandbox settings; default `process.env`. Serverless: read from the secrets. */
  env?: NodeJS.ProcessEnv
  /** Serverless: pi runs go to the EC2 runner, so docker-pi is never built here (ADR-012). */
  handoff?: RunnerHandoff
  /** Reads the keys saved in the console; absent on the host, which has no console. */
  secrets?: Pick<SecretStore, 'get'>
  /** Environments cannot use OpenCode Go without this explicit transport. */
  openCodeGoTransport?: typeof fetch
  /** Runner state directory for pending model usage. */
  settlementDir?: string
  /** Serverless: runs are read from history and may continue in a later invocation. */
  continuation?: Continuation
  /** Posts missing skills and patch outcomes in the sandbox's thread. */
  tell?: (reply: ThreadReply) => Promise<void>
  /** Connector tools of a run that has a requester; absent ⇒ none. */
  connectors?: ConnectorsFor
}

/** What starts a sandbox, for conversations and skills alike. */
export interface SandboxStarts {
  provider: ConfiguredProvider
  planner: SandboxPlanner
  handoff: RunnerHandoff | undefined
}

type Checkout = { commit: string; skills: SkillSet }

/** The allowed models, which providers are on, and the thread store: one view for answers, commands and starts. */
export const modelSettingsFor = (
  ports: StoragePorts,
  config: AppConfig,
  openCodeGoTransport?: typeof fetch,
): ModelSettingsDeps => ({
  access: environmentAccess(config, ports.config, openCodeGoTransport),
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

const skillThread = (channelId: string, ctx: Parameters<SkillExecutor['run']>[1]) => ({
  teamId: ctx?.teamId ?? '',
  channelId,
  threadTs: ctx?.threadTs ?? '',
})

/** Plans each skill run when it starts, like a conversation: provider, snapshot, budget, locks. */
export function plannedExecutor(
  { channelId, repo }: { channelId: string; repo: string },
  { provider, planner, handoff, ports }: SandboxStarts & { ports: StoragePorts },
): SkillExecutor {
  const run: SkillExecutor['run'] = async (invocation, ctx, started) => {
    const thread = skillThread(channelId, ctx)
    const start = invocation.start ?? (await planner.plan(thread))
    if (!start.ok) return notStarted(presentStartRefused(start.refusal))
    if (invocation.plugin && start.snapshot?.agent === 'claude-code')
      return notStarted(presentSkillUnavailable(invocation.skill))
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

/** Another host runs pi: the plugin skills are resolved here, where the run was accepted. */
function withPluginSkills(
  { skill, conversation, stop }: RunnerHandoff,
  ports: StoragePorts,
  checkout: RepositorySource['checkout'],
): RunnerHandoff {
  const pluginsFor = async (channelId: string, repo: string) => {
    // A checkout that fails here is read again by the runner, plugins included.
    const own = await checkout(repo).catch(() => undefined)
    const found = own && (await channelSkills(ports.config)(channelId, own.skills))
    const plugins = found?.runnable.flatMap(s => s.plugin ?? []) ?? []
    return plugins.length ? { plugins } : {}
  }
  return {
    stop,
    skill: {
      run: async (invocation, ...rest) => {
        if (invocation.start?.snapshot?.agent === 'claude-code')
          return skill.run(invocation, ...rest)
        const plugins = await pluginsFor(invocation.channelId, invocation.repo)
        return skill.run({ ...invocation, ...plugins }, ...rest)
      },
    },
    conversation: async run => {
      if (run.snapshot?.agent === 'claude-code') return conversation(run)
      return conversation({ ...run, ...(await pluginsFor(run.thread.channelId, run.repo)) })
    },
  }
}

/** docker-pi on this host. Built when first used. */
function dockerPi(
  { config, logger }: { config: AppConfig; logger: Logger },
  ports: StoragePorts,
  { isAllowed, checkout, cloneUrl }: RepositorySource,
  {
    env = process.env,
    secrets,
    openCodeGoTransport,
    settlementDir,
    tell,
    connectors,
    githubTokens,
  }: Pick<
    SandboxOptions,
    'env' | 'secrets' | 'openCodeGoTransport' | 'settlementDir' | 'tell' | 'connectors'
  > & {
    githubTokens: GitHubSource
  },
) {
  const pluginsOf = pluginsAt(ports)
  const publisher = tell && { publishInThread: tell }
  const resolveMount = async (repo: string, request?: StartJobRequest) => {
    if (!(await isAllowed(repo))) throw new Error('Unbound repository')
    // The local checkout is of one repository only: any other is read from its clone.
    const { commit, skills } = await checkout(repo).catch(() => repositorySnapshot(cloneUrl, repo))
    const own = {
      commit,
      skills: skills.runnable.map(s => s.path),
      reservedSkillNames: request?.keep && [
        ...skills.runnable.map(s => s.name),
        ...skills.errors.map(e => e.skill),
      ],
    }
    return { ...own, ...(await pluginsOf(skills, request)) }
  }
  return () =>
    dockerFactory(
      config,
      { ports, logger, secrets, openCodeGoTransport, env, settlementDir, connectors, publisher },
      loadDockerPiConfig(env),
      {
        resolveMount,
        workspace: gitWorkspace({ root: tmpdir(), cloneUrl }),
        copyPlugins: pluginCopy({ root: tmpdir(), filesAt: pluginFiles(config, githubTokens) }),
        onLeftOut: reportLeftOut(tell, 'pi'),
      },
    )()
}

/** Recheck the installed pin on every start, including a thread with a locked agent. */
async function availableAgents(
  store: StoragePorts['config'],
  { env = process.env, handoff }: Pick<SandboxOptions, 'env' | 'handoff'>,
) {
  const hasDocker = () => {
    try {
      return !!loadDockerPiConfig(env)
    } catch {
      return false
    }
  }
  const docker = !!handoff || hasDocker()
  const claude = docker && (await isClaudeCodeActive(store))
  return agentIds.filter(id => {
    if (id === 'managed-agents') return hasManagedAgents(env)
    return id === 'pi' ? docker : claude
  })
}

const plannerFor = (
  config: AppConfig,
  ports: StoragePorts,
  o: Pick<SandboxOptions, 'env' | 'handoff' | 'secrets' | 'openCodeGoTransport'>,
): SandboxPlanner =>
  sandboxPlanner({
    ...modelSettingsFor(ports, config, o.secrets && o.openCodeGoTransport),
    environments: ports.config,
    agents: () => availableAgents(ports.config, o),
    legacy: channelId => resolveProviderName(loadSandboxConfig(o.env), channelId),
  })

/** The start of every sandbox of this process, over the repositories' checkouts. */
export function sandboxStarts(
  { config, logger }: { config: AppConfig; logger: Logger },
  ports: StoragePorts,
  source: RepositorySource,
  o: SandboxOptions & { githubTokens: GitHubSource },
): SandboxStarts {
  const { env, continuation, handoff, connectors, githubTokens: tokens } = o
  const docker = handoff ? undefined : dockerPi({ config, logger }, ports, source, o)
  const pluginsOf = pluginsAt(ports)
  const mount = async (repo: string, request?: StartJobRequest) => {
    if (!(await source.isAllowed(repo))) return null
    const { commit, skills } = await source.checkout(repo)
    const own = { commit, skills: skills.runnable.map(s => s.name) }
    return { ...own, ...(await pluginsOf(skills, request)) }
  }
  const cloud = { store: ports.config, logger }
  const onLeftOut = reportLeftOut(o.tell, 'managed-agents')
  const patches = () =>
    patchService({ ports, env, publisher: o.tell && { publishInThread: o.tell } })
  const options = { continuation, tokens, env, docker, connectors, cloud, onLeftOut, patches }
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
  const handed = handoff && withPluginSkills(handoff, ports, source.checkout)
  return { provider, planner: plannerFor(config, ports, o), handoff: handed }
}

/** How thread commands and the pipeline reach the sandboxes. */
export function sandboxControls({ provider, planner, handoff }: SandboxStarts) {
  // The provider that owns the job: its thread may use another one than the channel.
  const owner = (jobId: string, channelId: string) => provider.ownerOf(jobId) ?? provider(channelId)
  return {
    provider: {
      stopWaiting: provider.stopWaiting,
      stop: async (jobId: string, channelId: string) => owner(jobId, channelId).stop(jobId),
      result: async (jobId: string, channelId: string) => owner(jobId, channelId).result(jobId),
    },
    planStart: planner.plan,
    providerOf: planner.providerOf,
    ...(handoff && { handOff: handoff.conversation, stopOnRunner: handoff.stop }),
    managed: provider.managed,
    kept: provider.kept,
  }
}
