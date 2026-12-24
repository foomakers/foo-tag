import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { RestGitHubReadApi, type InstallationTokenProvider } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  type AnthropicManagedAgentsOptions,
  createProviderResolver,
  type Continuation,
  ManagedAgentsSandboxProvider,
  ManagedAgentsSessionError,
} from '@learnn/execution'
import { parseRepo } from '@learnn/session'
import { githubTokensFor, readTokenFor } from './github-access.js'

/** Sandboxes keep the environment's Anthropic key (ADR-018): the console one does not reach them. */
export function sandboxAnthropic({ anthropic }: AppConfig): NonNullable<AppConfig['anthropic']> {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY is required to run a sandbox')
  return anthropic
}

/** The one construction of the Managed Agents client, so every route mounts private repositories. */
export function managedAgentsSdk(
  config: AppConfig,
  fetch?: AnthropicManagedAgentsOptions['fetch'],
  tokens: InstallationTokenProvider = githubTokensFor(config),
) {
  return new AnthropicManagedAgentsSdk({
    apiKey: sandboxAnthropic(config).apiKey,
    githubReadToken: async repo => {
      const grant = await tokens.token(parseRepo(repo), 'mount')
      if (grant.ok && grant.value) return grant.value
      if (config.github.app) throw new ManagedAgentsSessionError('Repository mount unavailable')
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
   * The bound checkout's commit and skills for a repository; failing falls back to the remote head,
   * `null` refuses a repository no channel is bound to.
   */
  checkedOut?: (repo: string) => Promise<{ commit: string; skills: readonly string[] }> | null,
  /** Serverless: runs are read from history and continue across invocations. */
  continuation?: Continuation,
  tokens: InstallationTokenProvider = githubTokensFor(config),
) {
  const token = readTokenFor(config, tokens)
  const github = new RestGitHubReadApi(token ? { token } : {})
  // One instance keeps its sessions, so a later `stop` reaches a run an earlier mention started.
  let managed: ManagedAgentsSandboxProvider | undefined
  return (channelId: string) =>
    createProviderResolver(loadSandboxConfig(), {
      'managed-agents': () =>
        (managed ??= new ManagedAgentsSandboxProvider({
          sdk: managedAgentsSdk(config, undefined, tokens),
          ...(continuation && { continuation }),
          resolveMount: async repo => {
            const checkout = checkedOut?.(repo)
            if (checkout === null) throw new Error('Unbound repository')
            const mount = await checkout?.catch(() => undefined)
            if (mount) return mount
            const head = await github.getRemoteHead(parseRepo(repo))
            if (!head.ok) throw new Error('Repository revision unavailable')
            return { commit: head.value, skills: [] }
          },
        })),
    }).resolve(channelId)
}
