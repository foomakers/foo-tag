import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { RestGitHubReadApi } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  createProviderResolver,
  ManagedAgentsSandboxProvider,
} from '@learnn/execution'
import { parseRepo } from '@learnn/session'

function githubReadToken(config: AppConfig) {
  const token = process.env['ANTHROPIC_GITHUB_READ_TOKEN']?.trim()
  const serviceSecrets = [
    config.github.token,
    config.anthropic.apiKey,
    config.slack.botToken,
    config.slack.appToken,
    config.slack.signingSecret,
  ]
  return token && !serviceSecrets.some(secret => secret?.trim() === token) ? token : undefined
}

/** Resolve only for a sandbox route, so provider availability cannot disable read-only replies. */
export function configuredProvider(config: AppConfig) {
  const github = new RestGitHubReadApi(config.github.token ? { token: config.github.token } : {})
  return (channelId: string) =>
    createProviderResolver(loadSandboxConfig(), {
      'managed-agents': () =>
        new ManagedAgentsSandboxProvider({
          sdk: new AnthropicManagedAgentsSdk({
            apiKey: config.anthropic.apiKey,
            githubReadToken: githubReadToken(config),
            agentId: process.env['ANTHROPIC_AGENT_ID']?.trim() ?? '',
            environmentId: process.env['ANTHROPIC_ENVIRONMENT_ID']?.trim() ?? '',
          }),
          resolveMount: async repo => {
            const head = await github.getRemoteHead(parseRepo(repo))
            if (!head.ok) throw new Error('Repository revision unavailable')
            return { commit: head.value, skills: [] }
          },
        }),
    }).resolve(channelId)
}
