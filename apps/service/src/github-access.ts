import {
  EnvInstallationTokenProvider,
  GitHubAppCloneSource,
  GitHubAppRepositoryAccess,
  GitHubAppTokenProvider,
  parseRepoName,
  RestGitHubReadApi,
  type GitHubTokenSource,
  type InstallationTokenProvider,
  type InstallationTokenUse,
  type RepoRef,
  type RepositoryAccess,
} from '@learnn/connectors'
import {
  presentGitHubAppMissing,
  presentGitHubUnreachable,
  type RepositoryCheck,
} from '@learnn/collaboration'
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

/** Only a GitHub App can be checked; with the legacy tokens GitHub answers at use. */
export const repositoryAccessFor = (
  config: Pick<AppConfig, 'github'>,
  tokens: InstallationTokenProvider,
): RepositoryAccess | undefined =>
  config.github.app ? new GitHubAppRepositoryAccess(tokens) : undefined

/** The same check, for the console: it words the problem itself. */
export const repositoryCheckFor = (
  config: Pick<AppConfig, 'github'>,
  tokens: InstallationTokenProvider,
): RepositoryCheck | undefined => {
  const access = repositoryAccessFor(config, tokens)
  if (!access) return undefined
  return async repo => {
    const result = await access.check(parseRepoName(repo))
    if (result.status === 'accessible') return undefined
    if (result.status === 'unavailable') return { problem: 'unavailable' }
    const { cause, installUrl } = result
    return { problem: 'app-missing', cause, installUrl }
  }
}

/** The refusal with its fix, or undefined when the repository is accessible. */
export async function githubAccessNotice(
  access: RepositoryAccess,
  repo: RepoRef,
  use: InstallationTokenUse,
): Promise<string | undefined> {
  const result = await access.check(repo, use)
  if (result.status === 'accessible') return undefined
  return result.status === 'app-missing'
    ? presentGitHubAppMissing(result.cause, result.installUrl)
    : presentGitHubUnreachable()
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
