import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { RestGitHubReadApi } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  type AnthropicManagedAgentsOptions,
  createProviderResolver,
  type Continuation,
  ManagedAgentsSandboxProvider,
  ManagedAgentsSessionError,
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
    agentId: process.env['ANTHROPIC_AGENT_ID']?.trim() ?? '',
    environmentId: process.env['ANTHROPIC_ENVIRONMENT_ID']?.trim() ?? '',
    ...(fetch && { fetch }),
  })
}

/** Resolve only for a sandbox route, so provider availability cannot disable read-only replies. */
export function configuredProvider(
  config: AppConfig,
  /**
   * The checkout's commit and skills for a repository; failing falls back to the remote head,
   * `null` refuses a repository no channel may use.
   */
  checkedOut?: (
    repo: string,
  ) => Promise<{ commit: string; skills: readonly string[] } | null> | null,
  /** Serverless: runs are read from history and continue across invocations. */
  continuation?: Continuation,
  source: GitHubSource = githubTokensFor(config),
) {
  // One instance keeps its sessions, so a later `stop` reaches a run an earlier mention started.
  let managed: ManagedAgentsSandboxProvider | undefined
  return (channelId: string) =>
    createProviderResolver(loadSandboxConfig(), {
      'managed-agents': () =>
        (managed ??= new ManagedAgentsSandboxProvider({
          sdk: managedAgentsSdk(config, undefined, source),
          ...(continuation && { continuation }),
          resolveMount: async repo => {
            const mount = checkedOut?.(repo)
            const checkout = mount && (await mount.catch(() => undefined))
            if (mount === null || checkout === null) throw new Error('Unbound repository')
            if (checkout) return checkout
            const { github, tokens } = await githubNow(config, source)
            const token = readTokenFor({ github }, tokens)
            const api = new RestGitHubReadApi(token ? { token } : {})
            const head = await api.getRemoteHead(parseRepo(repo))
            if (!head.ok) throw new Error('Repository revision unavailable')
            return { commit: head.value, skills: [] }
          },
        })),
    }).resolve(channelId)
}
