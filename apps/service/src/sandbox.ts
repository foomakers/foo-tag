import { loadSandboxConfig, type AppConfig } from '@learnn/shared'
import { RestGitHubReadApi } from '@learnn/connectors'
import {
  AnthropicManagedAgentsSdk,
  createProviderResolver,
  ManagedAgentsSandboxProvider,
  repositorySkills,
} from '@learnn/execution'
import { parseRepo } from '@learnn/session'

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
          sdk: new AnthropicManagedAgentsSdk({ apiKey: config.anthropic.apiKey }),
          resolveMount: async () => ({ commit, skills: skills.runnable.map(s => s.path) }),
        }),
    }).resolve(config.channel.channelId)
    return { provider, skills, githubTracker }
  }
}
