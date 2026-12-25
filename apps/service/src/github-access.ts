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
import { presentGitHubAppMissing, presentGitHubUnreachable } from '@learnn/collaboration'
import type { AppConfig } from '@learnn/shared'

/** The repository credentials in force. */
export type GitHubNow = { github: AppConfig['github']; tokens: InstallationTokenProvider }

/** The environment's own provider, or a read of what is in force: asked again on each use. */
export type GitHubSource = InstallationTokenProvider | (() => Promise<GitHubNow>)

export async function githubNow({ github }: AppConfig, source: GitHubSource): Promise<GitHubNow> {
  return typeof source === 'function' ? source() : { github, tokens: source }
}

/** The grants of the App in force; `undefined` without an App. */
export async function appTokensFor(config: AppConfig, source: GitHubSource) {
  const { github, tokens } = await githubNow(config, source)
  return github.app && tokens
}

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

/** The check before new work, only while an App is in force. */
export async function repositoryAccessFor(config: AppConfig, source: GitHubSource) {
  if (!(await appTokensFor(config, source))) return {}
  return {
    repositoryAccess: async (repo: RepoRef, use: InstallationTokenUse) => {
      const tokens = await appTokensFor(config, source)
      return tokens && githubAccessNotice(tokens, repo, use)
    },
  }
}

async function githubAccessNotice(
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
  return presentGitHubUnreachable()
}

function legacyIssueWriteToken(config: AppConfig) {
  return (
    (config.github.issueWriteToken ?? process.env['GITHUB_ISSUES_WRITE_TOKEN'])?.trim() || undefined
  )
}

export async function issueWriteTokenFor(
  config: AppConfig,
  source: GitHubSource,
): Promise<GitHubTokenSource | undefined> {
  const tokens = await appTokensFor(config, source)
  return tokens ? repo => tokens.token(repo, 'issue-write') : legacyIssueWriteToken(config)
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

/** Without an App the head is not asked. */
export function remoteHeadFor(config: AppConfig, source: GitHubSource) {
  return async (repo: string) => {
    const tokens = await appTokensFor(config, source)
    if (!tokens) return undefined
    const github = new RestGitHubReadApi({ token: ref => tokens.token(ref, 'read') })
    const head = await github.getRemoteHead(parseRepoName(repo))
    return head.ok ? head.value : undefined
  }
}

export function cloneUrlFor(config: AppConfig, source: GitHubSource) {
  return async (repo: string) => {
    const ref = parseRepoName(repo)
    const { github, tokens } = await githubNow(config, source)
    if (github.app) {
      const clone = await new GitHubAppCloneSource({ token: tokens }).cloneUrl(ref)
      if (!clone.ok) throw new Error('Repository clone access unavailable')
      return clone.value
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
