import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { RestGitHubReadApi } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  type AnthropicManagedAgentsOptions,
  createProviderResolver,
  type Continuation,
  ManagedAgentsSandboxProvider,
} from '@learnn/execution'
import { parseRepo } from '@learnn/session'

function githubReadToken(config: AppConfig) {
  const token = process.env['ANTHROPIC_GITHUB_READ_TOKEN']?.trim()
  const serviceSecrets = [
    config.github.token,
    process.env['GITHUB_ISSUES_WRITE_TOKEN'],
    config.anthropic.apiKey,
    config.slack?.botToken,
    config.slack?.appToken,
    config.slack?.signingSecret,
    config.telegram?.botToken,
  ]
  return token && !serviceSecrets.some(secret => secret?.trim() === token) ? token : undefined
}

/** The one construction of the Managed Agents client, so every route mounts private repositories. */
export function managedAgentsSdk(
  config: AppConfig,
  fetch?: AnthropicManagedAgentsOptions['fetch'],
) {
  return new AnthropicManagedAgentsSdk({
    apiKey: config.anthropic.apiKey,
    githubReadToken: githubReadToken(config),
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
) {
  const github = new RestGitHubReadApi(config.github.token ? { token: config.github.token } : {})
  // One instance keeps its sessions, so a later `stop` reaches a run an earlier mention started.
  let managed: ManagedAgentsSandboxProvider | undefined
  return (channelId: string) =>
    createProviderResolver(loadSandboxConfig(), {
      'managed-agents': () =>
        (managed ??= new ManagedAgentsSandboxProvider({
          sdk: managedAgentsSdk(config),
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
