import { GitHubAppTokenProvider } from '@learnn/connectors'
import type { AppConfig, ConfigStore, SecretStore } from '@learnn/shared'
import { githubTokensFor, type GitHubNow } from './github-access.js'

/** An App is in force but cannot be read: every grant is refused, never the environment's. */
const CLOSED: GitHubNow = {
  github: { app: { id: '', privateKey: '' } },
  tokens: { token: async () => ({ ok: false, reason: 'unavailable' }) },
}

/**
 * The App saved in the console, else the environment. The store and the key are read on every
 * call: a save, a rotation or a removal needs no restart, and a deleted key closes access.
 */
export function consoleGitHub(
  config: AppConfig,
  store: Pick<ConfigStore, 'getGitHubApp'>,
  secrets: Pick<SecretStore, 'get'> | undefined,
): () => Promise<GitHubNow> {
  const environment: GitHubNow = { github: config.github, tokens: githubTokensFor(config) }
  // One provider per saved key: its grants are never reused by the next one.
  let latest: { keyRef: string; now: GitHubNow } | undefined
  const read = async (): Promise<GitHubNow | undefined> => {
    const saved = await store.getGitHubApp()
    if (!saved) return environment
    const { appId: id, keyRef } = saved
    const privateKey = await secrets?.get(keyRef)
    if (!privateKey) return undefined
    if (latest?.keyRef !== keyRef) {
      const app = { id, privateKey }
      latest = { keyRef, now: { github: { app }, tokens: new GitHubAppTokenProvider(app) } }
    }
    return latest.now
  }
  return async () => {
    try {
      // Read twice: a rotation may delete the key between the two reads.
      return (await read()) ?? (await read()) ?? CLOSED
    } catch {
      return CLOSED
    }
  }
}
