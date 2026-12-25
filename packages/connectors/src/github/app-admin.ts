import { createPrivateKey, randomBytes } from 'node:crypto'
import {
  githubAppChangeSchema,
  type ConfigStore,
  type Logger,
  type SecretStore,
} from '@learnn/shared'
import { parseRepoName } from '../github.js'
import { GitHubAppTokenProvider } from './app-token-provider.js'
import type { GitHubAppMissingCause } from './clone-source.js'

export interface GitHubAppAdminDeps {
  config: Pick<
    ConfigStore,
    'getGitHubApp' | 'replaceGitHubApp' | 'listBindings' | 'listChannelDefaults'
  >
  secrets: Pick<SecretStore, 'get' | 'put' | 'delete'>
  /** The App of the environment, in use when the console has none. */
  environment?: { id: string; privateKey: string } | undefined
  logger: Pick<Logger, 'info' | 'warn'>
  fetch?: typeof globalThis.fetch
}

export interface GitHubAppView {
  /** Null when neither the console nor the environment has an App. */
  source: 'console' | 'environment' | null
  appId: string | undefined
  environmentAppId: string | undefined
  name?: string
  installUrl?: string
  /** Why the App in use could not be verified. */
  problem?: 'unreadable' | 'refused' | 'unreachable'
  repositories: GitHubRepositoryAccess[]
}

export type GitHubRepositoryAccess = { repo: string } & (
  | { status: 'verified' | 'unknown' }
  | { status: 'blocked'; cause: GitHubAppMissingCause }
)

export type GitHubAppSaveOutcome =
  | { status: 'saved' | 'key-refused' | 'key-unreachable' }
  | { status: 'invalid'; field: string }

export interface GitHubAppRemoveOutcome {
  status: 'removed'
}

const TARGET = 'github-app'

/** Both grants the workers need; `provider` is absent when the App itself does not answer. */
async function access(
  repo: string,
  provider: GitHubAppTokenProvider | undefined,
): Promise<GitHubRepositoryAccess> {
  if (!provider) return { repo, status: 'unknown' }
  const ref = parseRepoName(repo)
  const read = await provider.token(ref, 'read')
  const grant = read.ok ? await provider.token(ref, 'issue-write') : read
  if (grant.ok) return { repo, status: 'verified' }
  if (grant.reason === 'app-missing') return { repo, status: 'blocked', cause: grant.cause }
  return { repo, status: 'unknown' }
}

/** Every repository a channel is bound to, or may use by its defaults. */
async function boundRepositories({ config }: GitHubAppAdminDeps): Promise<string[]> {
  const [bindings, defaults] = await Promise.all([
    config.listBindings(),
    config.listChannelDefaults(),
  ])
  const repos = new Map<string, string>()
  for (const repo of [...bindings.map(b => b.repo), ...defaults.flatMap(d => d.repos ?? [])]) {
    if (repo && !repos.has(repo.toLowerCase())) repos.set(repo.toLowerCase(), repo)
  }
  return [...repos.values()].sort((a, b) => a.localeCompare(b))
}

/** GitHub's answer on the App in use, and on each bound repository. */
async function verify(deps: GitHubAppAdminDeps, appId: string, keyRef: string | undefined) {
  const privateKey = keyRef
    ? await deps.secrets.get(keyRef).catch(() => undefined)
    : deps.environment?.privateKey
  const fetch = deps.fetch ?? globalThis.fetch
  const provider = new GitHubAppTokenProvider({ id: appId, privateKey: privateKey ?? '', fetch })
  const app = await provider.authenticate()
  const repositories = await Promise.all(
    (await boundRepositories(deps)).map(repo => access(repo, app.ok ? provider : undefined)),
  )
  if (app.ok) return { name: app.name, installUrl: app.installUrl, repositories }
  const problem = app.reason === 'unavailable' ? ('unreachable' as const) : app.reason
  return { problem, repositories }
}

/** The App in use and its access to each bound repository, asked of GitHub now. */
export async function viewGitHubApp(deps: GitHubAppAdminDeps): Promise<GitHubAppView> {
  const environmentAppId = deps.environment?.id
  const saved = await deps.config.getGitHubApp()
  if (saved) {
    const verified = await verify(deps, saved.appId, saved.keyRef)
    return { source: 'console', appId: saved.appId, environmentAppId, ...verified }
  }
  const view = { appId: environmentAppId, environmentAppId }
  if (!environmentAppId) return { source: null, ...view, repositories: [] }
  return { source: 'environment', ...view, ...(await verify(deps, environmentAppId, undefined)) }
}

/** The RSA key of a pasted PEM, whatever happened to its line breaks. */
function rsaKey(pasted: string): string | undefined {
  const [, rsa, body] =
    /^-----BEGIN(RSA)?PRIVATEKEY-----([\w+/=]+)-----END(?:RSA)?PRIVATEKEY-----$/.exec(
      pasted.replace(/\\[rn]|\s/g, ''),
    ) ?? []
  if (!body) return undefined
  try {
    const key = createPrivateKey({
      key: Buffer.from(body, 'base64'),
      format: 'der',
      type: rsa ? 'pkcs1' : 'pkcs8',
    })
    if (key.asymmetricKeyType !== 'rsa') return undefined
    return key.export({ type: 'pkcs8', format: 'pem' }).toString()
  } catch {
    return undefined
  }
}

/** Best effort: a key left behind is named by nothing. */
async function deleteKey({ secrets, logger }: GitHubAppAdminDeps, keyRef: string): Promise<void> {
  await secrets
    .delete(keyRef)
    .catch(() => logger.warn({ target: TARGET, keyRef }, 'unused key not deleted'))
}

/** Deletes the key of a failed write, unless the write landed or the store cannot say. */
async function discard(deps: GitHubAppAdminDeps, keyRef: string): Promise<void> {
  const unused = await deps.config.getGitHubApp().then(
    saved => saved?.keyRef !== keyRef,
    () => false,
  )
  if (unused) await deleteKey(deps, keyRef)
}

/**
 * Saves App ID and key together: GitHub confirms the pair, the key is stored under a name of its
 * own, then one write makes it the one in use and the key it replaced is deleted. A failure at any
 * step leaves the previous App in use; a secrets or store failure throws.
 */
export async function saveGitHubApp(
  deps: GitHubAppAdminDeps,
  actor: string,
  request: unknown,
): Promise<GitHubAppSaveOutcome> {
  const { data: change, error } = githubAppChangeSchema.safeParse(request)
  if (!change) {
    const field = error.issues[0]?.path[0]
    return { status: 'invalid', field: typeof field === 'string' ? field : 'change' }
  }
  const { appId } = change
  const privateKey = rsaKey(change.privateKey)
  if (!privateKey) return { status: 'invalid', field: 'privateKey' }

  const { config, secrets, logger, fetch = globalThis.fetch } = deps
  const pair = await new GitHubAppTokenProvider({ id: appId, privateKey, fetch }).authenticate()
  if (!pair.ok) return { status: pair.reason === 'unavailable' ? 'key-unreachable' : 'key-refused' }

  const keyRef = await secrets.put(`github-app/${randomBytes(16).toString('hex')}`, privateKey)
  const replaced = await config
    .replaceGitHubApp({ appId, keyRef })
    .catch(async (error: unknown) => {
      await discard(deps, keyRef)
      throw error
    })
  logger.info({ actor, target: TARGET, fields: ['appId', 'key'] }, 'console setting saved')
  // A write the store client retried can answer with itself.
  if (replaced && replaced.keyRef !== keyRef) await deleteKey(deps, replaced.keyRef)
  return { status: 'saved' }
}

/** Back to the App of the environment, if any. */
export async function removeGitHubApp(
  deps: GitHubAppAdminDeps,
  actor: string,
): Promise<GitHubAppRemoveOutcome> {
  const replaced = await deps.config.replaceGitHubApp(undefined)
  if (replaced) {
    deps.logger.info({ actor, target: TARGET, fields: ['removed'] }, 'console setting saved')
    await deleteKey(deps, replaced.keyRef)
  }
  return { status: 'removed' }
}
