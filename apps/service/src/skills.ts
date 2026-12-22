import type { AllowlistStore } from '@learnn/collaboration'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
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
  parseRepo,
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
} from '@learnn/shared'
import {
  type Db,
  ProxyAuditStore,
  SqliteConnectorState,
  sessionStore,
} from '@learnn/storage-sqlite'
import { managedAgentsSdk } from './sandbox.js'
import { archiveOutput, objectStoreFromEnv } from './sandbox-result.js'

export interface SkillRuntime {
  /** A function defers loading: an unavailable checkout must not disable read-only replies. */
  skills: SkillSet | (() => Promise<SkillSet>)
  executor: SkillExecutor
  publishSkill?: SkillCommandDeps['publishSkill']
}

const MODEL_LEASE_TTL_MS = 24 * 60 * 60 * 1000

function dockerFactory(
  config: AppConfig,
  db: Db,
  docker: ReturnType<typeof loadDockerPiConfig>,
  mount: {
    resolveMount: Parameters<typeof createDockerPiFactory>[0]['resolveMount']
    workspace: ReturnType<typeof gitWorkspace>
  },
) {
  const { resolveMount, workspace } = mount
  return createDockerPiFactory({
    lifecycle: new DockerLifecycle(new NodeDockerRuntime()),
    image: docker.image,
    modelProxy: createModelProxy({
      audit: new ProxyAuditStore(db),
      budget: createBudget({ store: sessionStore(db) }),
      socketRoot: tmpdir(),
      model: config.anthropic.model,
      apiKey: config.anthropic.apiKey,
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
    settle: archiveOutput(db, objectStoreFromEnv()),
  })
}

async function repositoryRuntime(
  config: AppConfig,
  db: Db,
  { channelId, repo: boundRepoName }: AppConfig['channels'][number],
): Promise<SkillRuntime> {
  const sandbox = loadSandboxConfig()
  const docker =
    resolveProviderName(sandbox, channelId) === 'docker-pi' ? loadDockerPiConfig() : undefined
  const { owner, name } = parseRepo(boundRepoName)
  const url = new URL(
    `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`,
  )
  if (config.github.token) {
    url.username = 'x-access-token'
    url.password = config.github.token
  }
  const { skills, commit, branch } = await loadSkillSnapshot(url.href)
  const resolveMount = async (repo: string) => {
    if (repo !== boundRepoName) throw new Error('Unbound repository')
    return { commit, skills: skills.runnable.map(skill => skill.path) }
  }
  const workspace = gitWorkspace({ root: tmpdir(), cloneUrl: () => url.href, branch })
  const providers = createProviderResolver(sandbox, {
    'managed-agents': () =>
      new ManagedAgentsSandboxProvider({
        sdk: managedAgentsSdk(config),
        resolveMount,
      }),
    ...(docker && { 'docker-pi': dockerFactory(config, db, docker, { resolveMount, workspace }) }),
  })
  return { skills, executor: new SandboxSkillExecutor(providers.resolve(channelId)) }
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
  db: Db,
  runtime: SkillRuntime | ((channelId: string) => SkillRuntime) | undefined,
): Promise<Map<string, SkillRuntime>> {
  const runtimes = new Map<string, SkillRuntime>()
  for (const binding of config.channels) {
    runtimes.set(
      binding.channelId,
      typeof runtime === 'function'
        ? runtime(binding.channelId)
        : (runtime ?? (await repositoryRuntime(config, db, binding))),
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

async function catalogues(runtimes: Map<string, SkillRuntime>, db: Db) {
  const queued = await readQueuedJobs(sessionStore(db), true)
  const entries = new Map<string, Awaited<ReturnType<typeof knownSkills>>>()
  for (const [channelId, { skills }] of runtimes) {
    entries.set(channelId, await knownSkills(skills, queued))
  }
  return entries
}

/**
 * Each channel binding runs its own repository's skills. `runtime` overrides the repository
 * runtimes: one shared instance, or a per-channel resolver (which must supply `publishSkill`).
 */
export async function startCommands(
  deps: {
    config: AppConfig
    db: Db
    publisher: ConversationPublisher
    logger: Logger
    tracker?: RunTracker
    allowlist?: Pick<AllowlistStore, 'isAllowed'>
  } & Pick<SkillCommandDeps, 'timings' | 'activity'>,
  runtime?: SkillRuntime | ((channelId: string) => SkillRuntime),
) {
  const { config, db } = deps
  const tracker = deps.tracker ?? new RunTracker()
  const store = sessionStore(db)
  // A coordinator-only deployment may omit the provider. Never silently strand a backlog.
  if (!runtime && process.env['SANDBOX_PROVIDER'] === undefined) {
    const queued = await readQueuedJobs(store, true)
    if (queued.available && queued.value === 0) {
      await restoreRefusals({ ...deps, store })
      return { tracker }
    }
  }
  const runtimes = await bindingRuntimes(config, db, runtime)
  const routing = routeByChannel(runtimes, typeof runtime === 'function')
  const entries = await catalogues(runtimes, db)
  const entryFor = (channelId: string) =>
    entries.get(channelId) ?? { known: NO_SKILLS, load: async () => NO_SKILLS }
  const { executor, publishSkill } = routing
  const admission = await startSkillAdmission({
    ...deps,
    store,
    connectorState: new SqliteConnectorState(db),
    dataDir: dirname(db.name),
    channels: config.channels,
    tracker,
    skills: channelId => entryFor(channelId).known,
    executor,
    ...(publishSkill && { publishSkill }),
    limits: config.admission,
    botName: config.slack.botName,
  })
  const commandsFor = (channelId: string) => ({
    skills: entryFor(channelId).load,
    executor,
    admission,
    ...(publishSkill && { publishSkill }),
  })
  return { tracker, commandsFor, commands: commandsFor(config.channels[0]?.channelId ?? '') }
}
