import {
  EnvInstallationTokenProvider,
  GitHubAppCloneSource,
  GitHubAppTokenProvider,
  parseRepoName,
  type GitHubTokenSource,
  type InstallationTokenProvider,
} from '@learnn/connectors'
import type { AppConfig } from '@learnn/shared'

export function githubTokensFor(config: AppConfig): InstallationTokenProvider {
  if (config.github.app) return new GitHubAppTokenProvider(config.github.app)

  const issueWrite = process.env['GITHUB_ISSUES_WRITE_TOKEN']?.trim()
  const mount = legacyMountToken(config, issueWrite)
  return new EnvInstallationTokenProvider({
    ...(config.github.token && { read: config.github.token }),
    ...(mount && { mount }),
    ...(issueWrite && { issueWrite }),
  })
}

/** Mount credentials must stay distinct from service credentials. */
function legacyMountToken(config: AppConfig, issueWrite: string | undefined) {
  const mount = process.env['ANTHROPIC_GITHUB_READ_TOKEN']?.trim()
  const serviceSecrets = [
    config.github.token,
    issueWrite,
    config.anthropic.apiKey,
    config.slack?.botToken,
    config.slack?.appToken,
    config.slack?.signingSecret,
    config.telegram?.botToken,
  ]
  return mount && !serviceSecrets.some(secret => secret?.trim() === mount) ? mount : undefined
}

export function readTokenFor(
  { github }: Pick<AppConfig, 'github'>,
  tokens?: InstallationTokenProvider,
): GitHubTokenSource | undefined {
  if (!github.app) return github.token
  const provider = tokens ?? new GitHubAppTokenProvider(github.app)
  return repo => provider.token(repo, 'read')
}

export function cloneUrlFor(config: AppConfig, tokens: InstallationTokenProvider) {
  const app = config.github.app && new GitHubAppCloneSource({ token: tokens })
  return async (repo: string) => {
    const ref = parseRepoName(repo)
    if (app) {
      const source = await app.cloneUrl(ref)
      if (!source.ok) throw new Error('Repository clone access unavailable')
      return source.value
    }
    const url = new URL(
      `https://github.com/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.name)}.git`,
    )
    const grant = await tokens.token(ref, 'read')
    if (grant.ok) {
      url.username = 'x-access-token'
      url.password = grant.value
    }
    return url.href
  }
}
