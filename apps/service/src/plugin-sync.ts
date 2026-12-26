import {
  AnthropicSkillsApi,
  skillFilesAt,
  syncPluginSkills,
  type FetchLike,
  type GitHubFetch,
} from '@learnn/execution'
import type { AppConfig, MarketplaceStore } from '@learnn/shared'
import { appTokensFor, type GitHubSource } from './github-access.js'
import { hasManagedAgents, sandboxAnthropic } from './sandbox.js'

interface PluginSyncOptions {
  source: GitHubSource
  /** The sandbox settings. */
  env: NodeJS.ProcessEnv
  fetch?: FetchLike
  githubFetch?: GitHubFetch
}

/** Reads the files of plugin skills at a pin, with the GitHub App in force. */
export const pluginFiles =
  (config: AppConfig, source: GitHubSource, fetch?: GitHubFetch) =>
  async (repo: string, commit: string) => {
    const tokens = await appTokensFor(config, source)
    if (!tokens) throw new Error('A marketplace needs the GitHub App')
    const token = (ref: Parameters<typeof tokens.token>[0]) => tokens.token(ref, 'mount')
    return skillFilesAt({ repo, token, ...(fetch && { fetch }) }, commit)
  }

/** Registers a marketplace's plugin skills with the Skills API; nothing without Managed Agents. */
export function pluginSyncer(
  config: AppConfig,
  store: MarketplaceStore,
  { source, env, fetch, githubFetch }: PluginSyncOptions,
) {
  return async (repo: string): Promise<void> => {
    if (!hasManagedAgents(env)) return
    const { apiKey } = sandboxAnthropic(config)
    const api = new AnthropicSkillsApi({ apiKey, ...(fetch && { fetch }) })
    await syncPluginSkills({ store, api, filesAt: pluginFiles(config, source, githubFetch) }, repo)
  }
}
