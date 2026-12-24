import type { ChannelDefaults, ThreadSettings } from '@learnn/shared'

export interface ChannelRepositories {
  allowed: readonly string[]
  defaultRepo?: string | undefined
}

/** Why the service cannot use a repository. */
export type RepositoryProblem =
  | {
      problem: 'app-missing'
      cause: 'not-installed' | 'suspended' | 'permission-not-granted'
      installUrl: string
    }
  /** The check itself failed. */
  | { problem: 'unavailable' }

/** Undefined when the service reaches the repository. */
export type RepositoryCheck = (repo: string) => Promise<RepositoryProblem | undefined>

/** The saved list, else the binding's legacy `repo`: allowed and default. An unknown channel has none. */
export function channelRepositories(
  binding: { repo?: string | undefined } | undefined,
  saved: Pick<ChannelDefaults, 'repos' | 'defaultRepo'> | undefined,
): ChannelRepositories {
  if (binding && saved?.repos) {
    const { repos: allowed, defaultRepo } = saved
    return { allowed, ...(defaultRepo && { defaultRepo }) }
  }
  return binding?.repo ? { allowed: [binding.repo], defaultRepo: binding.repo } : { allowed: [] }
}

export type RepositoryResolution =
  | { kind: 'use'; repo: string; source: 'named' | 'thread' | 'default' }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'not-allowed'; repo: string }
  /** Another repository was named, but the thread's sandbox is on `repo`. */
  | { kind: 'locked'; repo: string }
  | { kind: 'none' }

const OWNER_NAME = String.raw`([a-z\d][a-z\d-]*\/[\w.-]*[\w-])`
const GITHUB_URL = new RegExp(
  String.raw`(?:https?:\/\/)?(?:www\.)?github\.com\/${OWNER_NAME}\S*`,
  'gi',
)
const FULL_NAME = new RegExp(String.raw`(?<=^|[^\w./-])${OWNER_NAME}`, 'gi')
const ANY_URL = /https?:\/\/\S+/gi
const BARE_WORD = /(?<=^|[^\w./-])[\w.-]*[\w-](?![\w/-])/g
/** Words that make a following `owner/name` a repository, when its owner is not a known one. */
const INTRODUCED = /\b(?:repo|repository|use|using|usa|on|su)[\s:`]+$/i
/** First segments of a path in the code, not an owner. */
const PATH_ROOT = /^(?:src|lib|libs|app|apps|packages|docs|tests?|scripts|tools|public|dist)\//i

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const nameOf = (repo: string) => repo.slice(repo.indexOf('/') + 1)
const unique = (repos: string[]) => [...new Set(repos)]

const candidatesOf = (allowed: readonly string[], name: string) =>
  allowed.filter(repo => same(repo, name) || same(nameOf(repo), name))

/** The allowed repository a full name, or a bare name no other shares, stands for. */
export function matchRepository(allowed: readonly string[], name: string): string | undefined {
  const [repo, ...others] = candidatesOf(allowed, name)
  return others.length ? undefined : repo
}

interface Mentions {
  /** `owner/name`s of the text, as written. */
  full: string[]
  /** What is left once they are removed. */
  rest: string
}

function mentionsOf(text: string, allowed: readonly string[]): Mentions {
  const full: string[] = []
  const owners = allowed.map(repo => repo.slice(0, repo.indexOf('/')))
  const isRepository = (repo: string, before: string) =>
    text.trim() === repo ||
    owners.some(owner => same(owner, repo.slice(0, repo.indexOf('/')))) ||
    (INTRODUCED.test(before) && !PATH_ROOT.test(repo))
  const rest = text
    .replace(GITHUB_URL, (_, repo: string) => (full.push(repo.replace(/\.git$/i, '')), ' '))
    .replace(ANY_URL, ' ')
    .replace(FULL_NAME, (repo: string, _: string, at: number, whole: string) => {
      if (isRepository(repo, whole.slice(0, at))) full.push(repo)
      return ' '
    })
  return { full, rest }
}

/** The repositories a text names: full names first, then bare ones. */
function namedIn(allowed: readonly string[], { full, rest }: Mentions): string[] {
  const named = full.length ? full : (rest.match(BARE_WORD) ?? [])
  return unique(named.flatMap(name => candidatesOf(allowed, name)))
}

type ThreadRepository = Pick<ThreadSettings, 'repo' | 'repoLocked'>

/** Allowed-only: thread lock, name in the text, thread choice (`''` = none), channel default. */
export function resolveRepository(
  repositories: ChannelRepositories,
  thread: ThreadRepository,
  text: string,
): RepositoryResolution {
  const { allowed } = repositories
  const mentions = mentionsOf(text, allowed)
  if (thread.repo && thread.repoLocked) return resolveLocked(allowed, thread.repo, mentions.full)
  if (!allowed.length) return { kind: 'none' }
  return resolveNamed(allowed, thread.repo, mentions) ?? resolveChosen(repositories, thread.repo)
}

function resolveNamed(
  allowed: readonly string[],
  current: string | undefined,
  mentions: Mentions,
): RepositoryResolution | undefined {
  const refused = mentions.full.find(name => !allowed.some(repo => same(repo, name)))
  if (refused) return { kind: 'not-allowed', repo: refused }
  const [repo, ...others] = namedIn(allowed, mentions)
  if (!repo) return undefined
  if (!others.length) return { kind: 'use', repo, source: 'named' }
  const candidates = [repo, ...others]
  // An ambiguous name the current choice satisfies changes nothing.
  return current && candidates.includes(current) ? undefined : { kind: 'ambiguous', candidates }
}

function resolveChosen(
  { allowed, defaultRepo }: ChannelRepositories,
  current: string | undefined,
): RepositoryResolution {
  if (current && allowed.includes(current)) return { kind: 'use', repo: current, source: 'thread' }
  if (current === '' || !defaultRepo) return { kind: 'none' }
  return { kind: 'use', repo: defaultRepo, source: 'default' }
}

function resolveLocked(
  allowed: readonly string[],
  repo: string,
  named: string[],
): RepositoryResolution {
  if (named.some(name => !same(name, repo))) return { kind: 'locked', repo }
  return allowed.includes(repo)
    ? { kind: 'use', repo, source: 'thread' }
    : { kind: 'not-allowed', repo }
}

const FILLER = /\b(?:use|using|usa|repo|repository|on|su|il|the)\b/gi

/** The text only chooses `repo`: there is nothing else to answer. */
export function isOnlyRepositoryName(text: string, repo: string): boolean {
  const { rest } = mentionsOf(text, [repo])
  const left = rest.replace(FILLER, ' ').match(BARE_WORD) ?? []
  return left.every(word => same(word, nameOf(repo)))
}
