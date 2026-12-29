import { loadSandboxConfig, type AppConfig, type SandboxProviderName } from '@learnn/shared'
import { RestGitHubReadApi } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  type AnthropicManagedAgentsOptions,
  createProviderResolver,
  type DockerPiSandboxProvider,
  type Continuation,
  type ConnectorsFor,
  type ManagedAgentsProviderDeps,
  ManagedAgentsSandboxProvider,
  ManagedAgentsSessionError,
  type ReportLeftOut,
  type SandboxProvider,
  type SessionMount,
  type StartJobRequest,
} from '@learnn/execution'
import { parseRepo } from '@learnn/session'
import { githubNow, githubTokensFor, readTokenFor, type GitHubSource } from './github-access.js'

/** Sandboxes keep the environment's Anthropic key (ADR-018): the console one does not reach them. */
export function sandboxAnthropic({ anthropic }: AppConfig): NonNullable<AppConfig['anthropic']> {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY is required to run a sandbox')
  return anthropic
}

/** The one construction of the Managed Agents client, so every route mounts private repositories. */
export function managedAgentsSdk(
  config: AppConfig,
  fetch?: AnthropicManagedAgentsOptions['fetch'],
  source: GitHubSource = githubTokensFor(config),
  env: NodeJS.ProcessEnv = process.env,
) {
  return new AnthropicManagedAgentsSdk({
    apiKey: sandboxAnthropic(config).apiKey,
    githubReadToken: async repo => {
      const { github, tokens } = await githubNow(config, source)
      const grant = await tokens.token(parseRepo(repo), 'mount')
      if (grant.ok && grant.value) return grant.value
      if (github.app) throw new ManagedAgentsSessionError('Repository mount unavailable')
      return undefined
    },
    agentId: env['ANTHROPIC_AGENT_ID']?.trim() ?? '',
    environmentId: env['ANTHROPIC_ENVIRONMENT_ID']?.trim() ?? '',
    ...(fetch && { fetch }),
  })
}

/** Whether Managed Agents is set up on this deployment. */
export const hasManagedAgents = (env: NodeJS.ProcessEnv): boolean =>
  !!env['ANTHROPIC_AGENT_ID']?.trim() && !!env['ANTHROPIC_ENVIRONMENT_ID']?.trim()

type JobOwner = SandboxProvider & { has(jobId: string): boolean }
type PiOwner = JobOwner & Pick<DockerPiSandboxProvider, 'kept' | 'stopKept' | 'stopWaiting'>

interface ProviderOptions {
  /** Serverless: runs are read from history and continue across invocations. */
  continuation?: Continuation | undefined
  tokens?: GitHubSource | undefined
  /** The sandbox settings; default `process.env`. */
  env?: NodeJS.ProcessEnv | undefined
  onLeftOut?: ReportLeftOut | undefined
  /** Builds docker-pi where containers run; absent in Lambda. */
  docker?: (() => PiOwner) | undefined
  /** Connector tools of the Managed Agents runs; docker-pi gets them from `docker`. */
  connectors?: ConnectorsFor | undefined
  /** What Managed Agents needs to apply network rules; without it they are refused. */
  cloud?: ManagedAgentsProviderDeps['cloud']
  patches?: () => NonNullable<ManagedAgentsProviderDeps['patches']>
}

/**
 * The provider an environment names, else the channel's configured one. Resolved only for a sandbox
 * route, so its availability cannot disable read-only replies.
 * A failed checkout falls back to the remote head. A null checkout refuses an unbound repository.
 */
export function configuredProvider(
  config: AppConfig,
  checkedOut?: (repo: string, request?: StartJobRequest) => Promise<SessionMount | null> | null,
  options: ProviderOptions = {},
) {
  const { continuation, tokens = githubTokensFor(config), env = process.env } = options
  const { docker, connectors, cloud, onLeftOut } = options
  const resolveMount = async (repo: string, request?: StartJobRequest) => {
    const mount = checkedOut?.(repo, request)
    const checkout = mount && (await mount.catch(() => undefined))
    if (mount === null || checkout === null) throw new Error('Unbound repository')
    if (checkout) return checkout
    const current = await githubNow(config, tokens)
    const token = readTokenFor(current, current.tokens)
    const api = new RestGitHubReadApi(token ? { token } : {})
    const head = await api.getRemoteHead(parseRepo(repo))
    if (!head.ok) throw new Error('Repository revision unavailable')
    return { commit: head.value, skills: [] }
  }
  // One instance each keeps its jobs, so a later `stop` reaches a run an earlier mention started.
  let managed: ManagedAgentsSandboxProvider | undefined
  let pi: PiOwner | undefined
  const openManaged = () =>
    (managed ??= new ManagedAgentsSandboxProvider({
      sdk: managedAgentsSdk(config, undefined, tokens, env),
      ...(continuation && { continuation }),
      ...(connectors && { connectors }),
      ...(cloud && { cloud }),
      ...(options.patches && { patches: options.patches() }),
      resolveMount,
      onLeftOut,
    }))
  const factories = {
    'managed-agents': openManaged,
    ...(docker && { 'docker-pi': () => (pi ??= docker()) }),
  }
  const resolve = (channelId: string, name?: SandboxProviderName): SandboxProvider => {
    const chosen = name ? { provider: name, channelOverrides: {} } : loadSandboxConfig(env)
    return createProviderResolver(chosen, factories).resolve(channelId)
  }
  return Object.assign(resolve, {
    ownerOf: (id: string): SandboxProvider | undefined => [managed, pi].find(p => p?.has(id)),
    managed: openManaged,
    /** pi sandboxes waiting for their thread's next run. */
    stopWaiting: async (key: string) => pi?.stopWaiting(key),
    kept: { count: () => pi?.kept ?? 0, stop: async () => pi?.stopKept() },
  })
}

export type ConfiguredProvider = ReturnType<typeof configuredProvider>
