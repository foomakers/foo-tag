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
  /** `name` may be a repository that is not allowed, a branch or a module: `repo` needs a yes. */
  | { kind: 'unsure'; name: string; repo: string }
  | { kind: 'none' }

const OWNER_NAME = String.raw`([a-z\d][a-z\d-]*\/[\w.-]*[\w-])`
const GITHUB_URL = new RegExp(
  String.raw`(?<=^|[^\w./-])(?:https?:\/\/)?(?:www\.)?github\.com\/${OWNER_NAME}\S*`,
  'gi',
)
const FULL_NAME = new RegExp(String.raw`(?<=^|[^\w./-])${OWNER_NAME}`, 'gi')
const ANY_URL = /https?:\/\/\S+/gi
const BARE_WORD = /(?<=^|[^\w./-])[\w.-]*[\w-](?![\w/-])/g
/** GitHub pages whose first segment is not an owner. */
const GITHUB_PAGE =
  /^(?:about|apps|codespaces|collections|contact|customer-stories|enterprise|events|explore|features|issues|login|marketplace|new|notifications|organizations|orgs|pricing|pulls|readme|resources|search|security|settings|site|solutions|sponsors|stars|topics|trending|users)\//i
/** What makes a following `owner/name` a repository, when its owner is not a known one. */
const INTRODUCED = /\b(?:repo|repository)[\s:`]+$/i
/** All the words before and after the name in a message that only chooses a repository. */
const ONLY_CHOICE =
  /^(?:(?:please|per favore) ?)?(?:use|using|usa|(?:(?:work|lavora) )?(?:on|su))?$/i
const ONLY_CHOICE_END = /^(?:please|per favore|for this|per questo)?$/i
/** An allowed repository after these is not the one to use. */
const REJECTED = /\b(?:not|non|instead of|invece di)[\s`]+$/i
/** Paths in the code and slashed words: `src/x`, `x/y.ts`, `and/or`, `CI/CD`, `12/24`. */
const NOT_REPOSITORY = [
  /^(?:src|lib|libs|app|apps|packages|docs|tests?|scripts|tools|public|dist)\//i,
  // No `js`: `vercel/next.js` is a repository.
  /\.(?:tsx?|jsx|json|md|s?css|html|ya?ml|toml|sql|py|go|rs|rb|java|kt|php)$/i,
  // A file more than one folder deep, whatever its extension.
  /^[^/]+\/[^/]+\/.*\.[a-z]\w*$/i,
  /^(?:and\/or|e\/o|async\/await|try\/catch|client\/server|read\/write|input\/output)$/i,
  /^[A-Z\d]+\/[A-Z\d]+$/,
]

/** The path a text starts with, without the final punctuation. */
const PATH = /^[\w./-]*[\w-]/

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const nameOf = (repo: string) => repo.slice(repo.indexOf('/') + 1)
const wordsOf = (text: string) => text.replace(/[^\p{L}\d]+/gu, ' ').trim()
const isPath = (name: string, text: string) =>
  [name, PATH.exec(text)?.[0] ?? name].some(path => NOT_REPOSITORY.some(other => other.test(path)))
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
  /** An unknown `x/y`, not a path or a slashed word, unless the text settles which one to use. */
  unsure?: string | undefined
}

function mentionsOf(text: string, allowed: readonly string[]): Mentions {
  const full: string[] = []
  let unsure: string | undefined
  let settled = false
  const owners = allowed.map(repo => repo.slice(0, repo.indexOf('/')))
  const isRepository = (repo: string, before: string, after: string, path: boolean) =>
    owners.some(owner => same(owner, repo.slice(0, repo.indexOf('/')))) ||
    ((INTRODUCED.test(before) ||
      (ONLY_CHOICE.test(wordsOf(before)) && ONLY_CHOICE_END.test(wordsOf(after)))) &&
      !path)
  const rest = text
    .replace(GITHUB_URL, (_, repo: string) => {
      if (!GITHUB_PAGE.test(repo)) {
        full.push(repo.replace(/\.git$/i, ''))
        settled = true
      }
      return ' '
    })
    .replace(ANY_URL, ' ')
    .replace(FULL_NAME, (repo: string, _: string, at: number, whole: string) => {
      const before = whole.slice(0, at)
      const path = isPath(repo, whole.slice(at))
      if (isRepository(repo, before, whole.slice(at + repo.length), path)) {
        full.push(repo)
        settled ||= !REJECTED.test(before)
      } else if (!path) {
        unsure ??= repo
      }
      return ' '
    })
  return { full, rest, unsure: settled ? undefined : unsure }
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
  const found =
    resolveNamed(allowed, thread.repo, mentions) ?? resolveChosen(repositories, thread.repo)
  return found.kind === 'use' && mentions.unsure
    ? { kind: 'unsure', name: mentions.unsure, repo: found.repo }
    : found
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
