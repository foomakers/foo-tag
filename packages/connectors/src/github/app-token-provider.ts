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
const PERMISSIONS: Record<InstallationTokenUse, Readonly<Record<string, 'read' | 'write'>>> = {
  read: { contents: 'read', issues: 'read' },
  mount: { contents: 'read' },
  'issue-write': { issues: 'write' },
}
const unavailable = { ok: false, reason: 'unavailable' } as const
type AppRequest = App['octokit']['request']

export interface GitHubAppTokenProviderOptions {
  id: string
  privateKey: string
  fetch?: typeof globalThis.fetch
  now?: () => number
}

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
  readonly #auth: AppRequest | string
  readonly #now: () => number
  readonly #tokens = new Map<string, { value: string; expiresAt: number }>()
  readonly #pending = new Map<string, Promise<InstallationTokenResult>>()
  #installUrl: Promise<string> | undefined

  constructor(options: GitHubAppTokenProviderOptions) {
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

  async token(repo: RepoRef, use: InstallationTokenUse): Promise<InstallationTokenResult> {
    if (typeof this.#auth === 'string') return { ...unavailable, detail: this.#auth }

    const key = JSON.stringify([repo.owner.toLowerCase(), repo.name.toLowerCase(), use])
    const cached = this.#tokens.get(key)
    if (cached && cached.expiresAt > this.#now() + REFRESH_MARGIN_MS) {
      return { ok: true, value: cached.value }
    }
    const pending = this.#pending.get(key)
    if (pending) return pending

    this.#tokens.delete(key)
    const request = this.#mint(this.#auth, repo, use, key)
      .catch((error: unknown) =>
        statusOf(error) === 401
          ? { ...unavailable, detail: 'Check GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY' }
          : unavailable,
      )
      .finally(() => this.#pending.delete(key))
    this.#pending.set(key, request)
    return request
  }

  async #mint(
    request: AppRequest,
    repo: RepoRef,
    use: InstallationTokenUse,
    key: string,
  ): Promise<InstallationTokenResult> {
    const installation = await request('GET /repos/{owner}/{repo}/installation', {
      owner: repo.owner,
      repo: repo.name,
    }).catch((error: unknown) => {
      if (statusOf(error) === 404) return null
      throw error
    })
    if (!installation) return this.#missing(request, 'not-installed')
    if (installation.data.suspended_at) return this.#missing(request, 'suspended')

    const permissions = PERMISSIONS[use]
    const minted = await request('POST /app/installations/{installation_id}/access_tokens', {
      installation_id: installation.data.id,
      repositories: [repo.name],
      permissions,
    }).catch((error: unknown) => {
      if (statusOf(error) === 422) return null
      throw error
    })
    if (!minted) return this.#missing(request, 'permission-not-granted')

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
    this.#tokens.set(key, { value: token, expiresAt })
    return { ok: true, value: token }
  }

  async #missing(
    request: AppRequest,
    cause: GitHubAppMissingCause,
  ): Promise<InstallationTokenResult> {
    this.#installUrl ??= request('GET /app')
      .then(({ data }) => {
        if (!data?.slug || !/^[a-z0-9-]+$/.test(data.slug))
          throw new Error('Invalid GitHub App slug')
        return `https://github.com/apps/${data.slug}/installations/new`
      })
      .catch((error: unknown) => {
        this.#installUrl = undefined
        throw error
      })
    return { ok: false, reason: 'app-missing', cause, installUrl: await this.#installUrl }
  }
}
