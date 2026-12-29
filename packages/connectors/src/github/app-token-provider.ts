import { createPrivateKey } from 'node:crypto'
import { App } from '@octokit/app'
import type { RepoRef } from '../github.js'
import type {
  GitHubAppMissingCause,
  InstallationTokenProvider,
  InstallationTokenResult,
  InstallationTokenUse,
} from './clone-source.js'

const REFRESH_MARGIN_MS = 5 * 60_000
const APP_CHECK_TIMEOUT_MS = 2_000
const PERMISSIONS: Record<InstallationTokenUse, Readonly<Record<string, 'read' | 'write'>>> = {
  read: { contents: 'read', issues: 'read' },
  mount: { contents: 'read' },
  'issue-write': { issues: 'write' },
}
const unavailable = { ok: false, reason: 'unavailable' } as const
type AppRequest = App['octokit']['request']
type GrantCheck = { repo: RepoRef; use: InstallationTokenUse; key: string; signal: AbortSignal }

async function withDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(controller.signal.reason)
    }, APP_CHECK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([run(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}

export interface GitHubAppTokenProviderOptions {
  id: string
  privateKey: string
  fetch?: typeof globalThis.fetch
  now?: () => number
}

export type GitHubAppAuthentication =
  | { ok: true; name: string; installUrl: string }
  /** `unreadable`: the pair is malformed; `refused`: GitHub does not accept it. */
  | { ok: false; reason: 'unreadable' | 'refused' | 'unavailable' }

function statusOf(error: unknown): unknown {
  return error && typeof error === 'object' && 'status' in error ? error.status : undefined
}

function validKey(privateKey: string): boolean {
  try {
    return createPrivateKey(privateKey).asymmetricKeyType === 'rsa'
  } catch {
    return false
  }
}

async function readApp(request: AppRequest) {
  const { data } = await withDeadline(signal => request('GET /app', { request: { signal } }))
  if (!data?.slug || !/^[a-z0-9-]+$/.test(data.slug)) throw new Error('Invalid GitHub App slug')
  const installUrl = `https://github.com/apps/${data.slug}/installations/new`
  return { id: String(data.id), name: data.name, installUrl }
}

function matchesRepositoryScope(
  repositories: readonly { full_name: string }[] | undefined,
  repo: RepoRef,
): boolean {
  if (!repositories) return true
  return (
    repositories.length === 1 &&
    repositories[0]?.full_name.toLowerCase() === `${repo.owner}/${repo.name}`.toLowerCase()
  )
}

export class GitHubAppTokenProvider implements InstallationTokenProvider {
  readonly #id: string
  readonly #auth: AppRequest | string
  readonly #now: () => number
  readonly #tokens = new Map<string, { value: string; expiresAt: number; installationId: number }>()
  readonly #pending = new Map<string, Promise<InstallationTokenResult>>()
  #installUrl: Promise<string> | undefined

  constructor(options: GitHubAppTokenProviderOptions) {
    this.#id = options.id
    this.#now = options.now ?? Date.now
    if (!/^[1-9]\d*$/.test(options.id)) {
      this.#auth = 'Invalid GITHUB_APP_ID'
      return
    }
    if (!validKey(options.privateKey)) {
      this.#auth = 'Invalid GITHUB_APP_PRIVATE_KEY'
      return
    }

    const silent = () => {}
    const app = new App({
      appId: options.id,
      privateKey: options.privateKey,
      log: { debug: silent, info: silent, warn: silent, error: silent },
    })
    this.#auth = app.octokit.request.defaults({
      headers: { 'X-GitHub-Api-Version': '2022-11-28' },
      request: { fetch: options.fetch ?? globalThis.fetch },
    })
  }

  /** Asks GitHub whether App ID and key belong together. */
  async authenticate(): Promise<GitHubAppAuthentication> {
    if (typeof this.#auth === 'string') return { ok: false, reason: 'unreadable' }
    try {
      const { id, name, installUrl } = await readApp(this.#auth)
      return id === this.#id ? { ok: true, name, installUrl } : { ok: false, reason: 'refused' }
    } catch (error) {
      const refused = [401, 404].some(status => status === statusOf(error))
      return { ok: false, reason: refused ? 'refused' : 'unavailable' }
    }
  }

  async token(
    repo: RepoRef,
    use: InstallationTokenUse,
    { recheckInstallation = false } = {},
  ): Promise<InstallationTokenResult> {
    const auth = this.#auth
    if (typeof auth === 'string') return { ...unavailable, detail: auth }

    const key = JSON.stringify([repo.owner.toLowerCase(), repo.name.toLowerCase(), use])
    const pending = this.#pending.get(key)
    if (pending) return pending
    const cached = this.#tokens.get(key)
    if (!recheckInstallation && cached && cached.expiresAt > this.#now() + REFRESH_MARGIN_MS) {
      return { ok: true, value: cached.value }
    }

    const request = withDeadline(signal => this.#resolveToken(auth, { repo, use, key, signal }))
      .catch((error: unknown) =>
        statusOf(error) === 401
          ? { ...unavailable, detail: 'Check GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY' }
          : unavailable,
      )
      .finally(() => this.#pending.delete(key))
    this.#pending.set(key, request)
    return request
  }

  async #resolveToken(request: AppRequest, check: GrantCheck): Promise<InstallationTokenResult> {
    const { repo, use, key, signal } = check
    const cached = this.#tokens.get(key)
    this.#tokens.delete(key)
    const installation = await request('GET /repos/{owner}/{repo}/installation', {
      owner: repo.owner,
      repo: repo.name,
      request: { signal },
    }).catch((error: unknown) => {
      if (statusOf(error) === 404) return null
      throw error
    })
    signal.throwIfAborted()
    if (!installation) return this.#missing(request, 'not-installed')
    if (installation.data.suspended_at) return this.#missing(request, 'suspended')

    const permissions = PERMISSIONS[use]
    const { id: installationId } = installation.data
    const grantedToInstallation: Readonly<Record<string, string | undefined>> | undefined =
      installation.data.permissions
    if (
      grantedToInstallation &&
      Object.entries(permissions).some(([name, level]) => {
        const granted = grantedToInstallation[name]
        return granted !== level && !(level === 'read' && granted === 'write')
      })
    ) {
      return this.#missing(request, 'permission-not-granted')
    }
    if (
      cached?.installationId === installationId &&
      cached.expiresAt > this.#now() + REFRESH_MARGIN_MS
    ) {
      this.#tokens.set(key, cached)
      return { ok: true, value: cached.value }
    }
    return this.#mint(request, check, installationId)
  }

  async #mint(
    request: AppRequest,
    { repo, use, key, signal }: GrantCheck,
    installationId: number,
  ): Promise<InstallationTokenResult> {
    const permissions = PERMISSIONS[use]
    const minted = await request('POST /app/installations/{installation_id}/access_tokens', {
      installation_id: installationId,
      repositories: [repo.name],
      permissions,
      request: { signal },
    })
    signal.throwIfAborted()

    const { expires_at, token, repositories } = minted.data
    const granted: Readonly<Record<string, string>> = minted.data.permissions ?? {}
    const extraGrant = Object.entries(granted).some(([name, level]) =>
      name === 'metadata'
        ? level !== 'read'
        : !Object.hasOwn(permissions, name) || (level !== permissions[name] && level !== 'read'),
    )
    if (extraGrant) return unavailable
    if (Object.entries(permissions).some(([name, level]) => granted[name] !== level)) {
      return this.#missing(request, 'permission-not-granted')
    }

    if (!matchesRepositoryScope(repositories, repo)) return unavailable
    const expiresAt = Date.parse(expires_at)
    if (!token || !(expiresAt > this.#now() + REFRESH_MARGIN_MS)) return unavailable
    this.#tokens.set(key, { value: token, expiresAt, installationId })
    return { ok: true, value: token }
  }

  async #missing(
    request: AppRequest,
    cause: GitHubAppMissingCause,
  ): Promise<InstallationTokenResult> {
    this.#installUrl ??= readApp(request)
      .then(app => app.installUrl)
      .catch((error: unknown) => {
        this.#installUrl = undefined
        throw error
      })
    return { ok: false, reason: 'app-missing', cause, installUrl: await this.#installUrl }
  }
}
