import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { RestGitHubReadApi } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  createProviderResolver,
  ManagedAgentsSandboxProvider,
  repositorySkills,
} from '@learnn/execution'
import { parseRepo } from '@learnn/session'

function githubReadToken(config: AppConfig) {
  const token = process.env['ANTHROPIC_GITHUB_READ_TOKEN']?.trim()
  const serviceSecrets = [
    config.github.token,
    process.env['GITHUB_ISSUES_WRITE_TOKEN'],
    config.anthropic.apiKey,
    config.slack.botToken,
    config.slack.appToken,
    config.slack.signingSecret,
  ]
  return token && !serviceSecrets.some(secret => secret?.trim() === token) ? token : undefined
}

function managedAgentsSdk(config: AppConfig) {
  return new AnthropicManagedAgentsSdk({
    apiKey: config.anthropic.apiKey,
    githubReadToken: githubReadToken(config),
    agentId: process.env['ANTHROPIC_AGENT_ID']?.trim() ?? '',
    environmentId: process.env['ANTHROPIC_ENVIRONMENT_ID']?.trim() ?? '',
  })
}

/** Resolve only for a sandbox route, so provider availability cannot disable read-only replies. */
export function configuredProvider(config: AppConfig) {
  const github = new RestGitHubReadApi(config.github.token ? { token: config.github.token } : {})
  return (channelId: string) =>
    createProviderResolver(loadSandboxConfig(), {
      'managed-agents': () =>
        new ManagedAgentsSandboxProvider({
          sdk: managedAgentsSdk(config),
          resolveMount: async repo => {
            const head = await github.getRemoteHead(parseRepo(repo))
            if (!head.ok) throw new Error('Repository revision unavailable')
            return { commit: head.value, skills: [] }
          },
        }),
    }).resolve(channelId)
}

/** One revision per dispatch. Read-only mentions never need a working sandbox. */
export function prepareSandbox(config: AppConfig) {
  const github = new RestGitHubReadApi(config.github.token ? { token: config.github.token } : {})
  return async () => {
    const sandbox = loadSandboxConfig()
    const { commit, skills, githubTracker } = await repositorySkills(
      github,
      parseRepo(config.channel.repo),
    )
    const provider = createProviderResolver(sandbox, {
      'managed-agents': () =>
        new ManagedAgentsSandboxProvider({
          sdk: managedAgentsSdk(config),
          resolveMount: async () => ({ commit, skills: skills.runnable.map(s => s.path) }),
        }),
    }).resolve(config.channel.channelId)
    return { provider, skills, githubTracker }
  }
}
