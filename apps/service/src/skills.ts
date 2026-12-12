import { tmpdir } from 'node:os'
import {
  AnthropicManagedAgentsSdk,
  createDockerPiFactory,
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
  parseRepo,
  readQueuedJobs,
  restoreRefusals,
  SandboxSkillExecutor,
  startSkillAdmission,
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
  skills: SkillSet
  executor: SkillExecutor
}

async function repositoryRuntime(config: AppConfig): Promise<SkillRuntime> {
  const sandbox = loadSandboxConfig()
  const docker =
    resolveProviderName(sandbox, config.channel.channelId) === 'docker-pi'
      ? loadDockerPiConfig()
      : undefined
  const { owner, name } = parseRepo(config.channel.repo)
  const url = new URL(
    `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`,
  )
  if (config.github.token) {
    url.username = 'x-access-token'
    url.password = config.github.token
  }
  const { skills, commit, branch } = await loadSkillSnapshot(url.href)
  const resolveMount = async (repo: string) => {
    if (repo !== config.channel.repo) throw new Error('Unbound repository')
    return { commit, skills: skills.runnable.map(skill => skill.path) }
  }
  const workspace = gitWorkspace({ root: tmpdir(), cloneUrl: () => url.href, branch })
  const providers = createProviderResolver(sandbox, {
    'managed-agents': () =>
      new ManagedAgentsSandboxProvider({
        sdk: new AnthropicManagedAgentsSdk({ apiKey: config.anthropic.apiKey }),
        resolveMount,
      }),
    ...(docker && {
      'docker-pi': createDockerPiFactory({
        lifecycle: new DockerLifecycle(new NodeDockerRuntime()),
        image: docker.image,
        resolveMount,
        prepareWorkspace: (repo, sha) =>
          workspace(repo, sha).catch(() => {
            throw new Error('Cannot prepare the skill workspace')
          }),
        sockets: [{ hostPath: docker.modelProxySocket, containerPath: '/run/model-proxy.sock' }],
      }),
    }),
  })
  return { skills, executor: new SandboxSkillExecutor(providers.resolve(config.channel.channelId)) }
}

export async function startCommands(
  deps: { config: AppConfig; db: Db; publisher: SlackPublisher; logger: Logger },
  runtime?: SkillRuntime,
) {
  const { config, db } = deps
  const tracker = new RunTracker()
  // A coordinator-only deployment may omit the provider. Never silently strand a backlog.
  if (!runtime && process.env['SANDBOX_PROVIDER'] === undefined) {
    const queued = readQueuedJobs(db, true)
    if (queued.available && queued.value === 0) {
      restoreRefusals(deps)
      return { tracker }
    }
  }
  const { skills, executor } = runtime ?? (await repositoryRuntime(config))
  const admission = startSkillAdmission({
    ...deps,
    channel: config.channel,
    tracker,
    skills,
    executor,
    limits: config.admission,
    botName: config.slack.botName,
  })
  return { tracker, commands: { skills, admission } }
}
