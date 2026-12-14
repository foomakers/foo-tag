import type { AllowlistStore } from '@learnn/collaboration'
import { tmpdir } from 'node:os'
import {
  AnthropicManagedAgentsSdk,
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
  type Db,
  type Logger,
} from '@learnn/shared'
import type { SlackPublisher } from '@learnn/slack'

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
      db,
      budget: createBudget({ db }),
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
    sockets: [{ hostPath: docker.modelProxySocket, containerPath: '/run/model-proxy.sock' }],
  })
}

async function repositoryRuntime(config: AppConfig, db: Db): Promise<SkillRuntime> {
  const sandbox = loadSandboxConfig()
  const { channelId = '', repo: boundRepoName = '' } = config.channels[0] ?? {}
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
        sdk: new AnthropicManagedAgentsSdk({
          apiKey: config.anthropic.apiKey,
          agentId: process.env['ANTHROPIC_AGENT_ID']?.trim() ?? '',
          environmentId: process.env['ANTHROPIC_ENVIRONMENT_ID']?.trim() ?? '',
        }),
        resolveMount,
      }),
    ...(docker && { 'docker-pi': dockerFactory(config, db, docker, { resolveMount, workspace }) }),
  })
  return { skills, executor: new SandboxSkillExecutor(providers.resolve(channelId)) }
}

/** Queued jobs are checked against the latest loaded set; a lazy loader is only awaited to restore a backlog. */
async function knownSkills(
  skills: SkillRuntime['skills'],
  queued: ReturnType<typeof readQueuedJobs>,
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

export async function startCommands(
  deps: {
    config: AppConfig
    db: Db
    publisher: SlackPublisher
    logger: Logger
    tracker?: RunTracker
    allowlist?: Pick<AllowlistStore, 'isAllowed'>
  } & Pick<SkillCommandDeps, 'timings' | 'activity'>,
  runtime?: SkillRuntime,
) {
  const { config, db } = deps
  const tracker = deps.tracker ?? new RunTracker()
  // A coordinator-only deployment may omit the provider. Never silently strand a backlog.
  if (!runtime && process.env['SANDBOX_PROVIDER'] === undefined) {
    const queued = readQueuedJobs(db, true)
    if (queued.available && queued.value === 0) {
      restoreRefusals(deps)
      return { tracker }
    }
  }
  const { skills, executor, publishSkill } = runtime ?? (await repositoryRuntime(config, db))
  const { known, load } = await knownSkills(skills, readQueuedJobs(db, true))
  const admission = startSkillAdmission({
    ...deps,
    channels: config.channels,
    tracker,
    skills: known,
    executor,
    ...(publishSkill && { publishSkill }),
    limits: config.admission,
    botName: config.slack.botName,
  })
  return {
    tracker,
    commands: { skills: load, executor, admission, ...(publishSkill && { publishSkill }) },
  }
}
