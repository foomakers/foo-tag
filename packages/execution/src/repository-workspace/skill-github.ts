import { SKILL_MANIFEST } from './skill-loader.js'
import { declaredLinearTeam, declaresGitHubTracker, loadSkills } from './skill-validator.js'

export interface GitHubResponse {
  ok: boolean
  status: number
  json(): Promise<unknown>
  text(): Promise<string>
}

export type GitHubFetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<GitHubResponse>

export interface GitHubSkillSource {
  /** `owner/name`. */
  repo: string
  /** Read-only token; sent as a bearer header, never logged or put in an error. */
  token?: string
  fetch?: GitHubFetch
}

const API = 'https://api.github.com'
const FAILURE = 'Cannot read the bound repository for skills'

const encoded = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/**
 * The skill catalogue of a repository read through the GitHub contents API, pinned to the head
 * commit: the same result as `loadSkillSnapshot`, for a runtime without `git`.
 */
export async function loadSkillSnapshotFromGitHub({ repo, token, fetch }: GitHubSkillSource) {
  const send = fetch ?? ((url, init) => globalThis.fetch(url, init) as Promise<GitHubResponse>)
  const get = (path: string, accept = 'application/vnd.github+json') =>
    send(`${API}/repos/${repo}${path}`, {
      headers: {
        accept,
        'x-github-api-version': '2022-11-28',
        ...(token && { authorization: `Bearer ${token}` }),
      },
    })
  const must = async (path: string): Promise<unknown> => {
    const response = await get(path).catch(() => undefined)
    if (!response?.ok) throw new Error(FAILURE)
    return response.json()
  }
  const branch = field(await must(''), 'default_branch')
  const commit = field(await must(`/commits/${encodeURIComponent(String(branch))}`), 'sha')
  if (typeof branch !== 'string' || typeof commit !== 'string') throw new Error(FAILURE)
  const ref = `?ref=${commit}`
  const skills = await loadSkills({
    async listSkillDirs(root) {
      const response = await get(`/contents/${encoded(root)}${ref}`).catch(() => undefined)
      if (response?.status === 404) return []
      if (!response?.ok) throw new Error(FAILURE)
      const entries = await response.json()
      return Array.isArray(entries)
        ? entries.flatMap(e => (field(e, 'type') === 'dir' ? [String(field(e, 'name'))] : []))
        : []
    },
    async readManifest(root, name) {
      const path = `/contents/${encoded(`${root}/${name}/${SKILL_MANIFEST}`)}${ref}`
      const response = await get(path, 'application/vnd.github.raw+json').catch(() => undefined)
      if (response?.status === 404) return null
      if (!response?.ok) throw new Error(FAILURE)
      return response.text()
    },
  })
  const adoption = await readAdoption(get, ref)
  return {
    commit,
    branch,
    skills,
    adoption,
    githubTracker: declaresGitHubTracker(adoption),
    linearTeam: declaredLinearTeam(adoption),
  }
}

/** The adoption file the tracker declaration comes from; absent or unreadable declares nothing. */
async function readAdoption(
  get: (path: string, accept?: string) => Promise<GitHubResponse>,
  ref: string,
): Promise<string> {
  const path = `/contents/.pair/adoption/tech/way-of-working.md${ref}`
  const response = await get(path, 'application/vnd.github.raw+json').catch(() => undefined)
  return response?.ok ? response.text() : ''
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined
}
