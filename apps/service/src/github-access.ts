import {
  EnvInstallationTokenProvider,
  GitHubAppCloneSource,
  GitHubAppTokenProvider,
  parseRepoName,
  RestGitHubReadApi,
  type GitHubTokenSource,
  type InstallationTokenProvider,
  type InstallationTokenUse,
  type RepoRef,
} from '@learnn/connectors'
import { presentConnectorNotice, presentGitHubAppMissing } from '@learnn/collaboration'
import type { AppConfig } from '@learnn/shared'

export function githubTokensFor(config: AppConfig): InstallationTokenProvider {
  if (config.github.app) return new GitHubAppTokenProvider(config.github.app)

  const issueWrite = legacyIssueWriteToken(config)
  const mount = legacyMountToken(config, issueWrite)
  return new EnvInstallationTokenProvider({
    ...(config.github.token && { read: config.github.token }),
    ...(mount && { mount }),
    ...(issueWrite && { issueWrite }),
  })
}

export async function githubAccessNotice(
  tokens: InstallationTokenProvider,
  repo: RepoRef,
  use: InstallationTokenUse,
) {
  const grant = await tokens.token(repo, use, { recheckInstallation: true }).catch(() => undefined)
  if (grant?.ok && grant.value) return
  if (
    grant?.ok === false &&
    grant.reason === 'app-missing' &&
    /^https:\/\/github\.com\/apps\/[a-z0-9-]+\/installations\/new$/.test(grant.installUrl)
  ) {
    return presentGitHubAppMissing(grant.cause, grant.installUrl)
  }
  return presentConnectorNotice({
    connector: 'github',
    event: 'unavailable',
    reason: 'transient-timeout',
  })
}

function legacyIssueWriteToken(config: AppConfig) {
  return (
    (config.github.issueWriteToken ?? process.env['GITHUB_ISSUES_WRITE_TOKEN'])?.trim() || undefined
  )
}

export function issueWriteTokenFor(
  config: AppConfig,
  provider: InstallationTokenProvider,
): GitHubTokenSource | undefined {
  return config.github.app
    ? repo => provider.token(repo, 'issue-write')
    : legacyIssueWriteToken(config)
}

/** Mount credentials must stay distinct from service credentials. */
function legacyMountToken(config: AppConfig, issueWrite: string | undefined) {
  const mount = (config.github.mountToken ?? process.env['ANTHROPIC_GITHUB_READ_TOKEN'])?.trim()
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

export function remoteHeadFor(config: AppConfig, tokens: InstallationTokenProvider) {
  const token = readTokenFor(config, tokens)
  const github = new RestGitHubReadApi(token ? { token } : {})
  return async (repo: string) => {
    const head = await github.getRemoteHead(parseRepoName(repo))
    return head.ok ? head.value : undefined
  }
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
