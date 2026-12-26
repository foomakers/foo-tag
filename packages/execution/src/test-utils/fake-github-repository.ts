import { createHash } from 'node:crypto'
import type { GitHubFetch, GitHubResponse } from '../repository-workspace/skill-github.js'

export type FakeCommit = Record<string, string | { symlink: string }>

const sha = (value: unknown) => createHash('sha1').update(JSON.stringify(value)).digest('hex')
const answer = (status: number, body: unknown): GitHubResponse => ({
  ok: status < 300,
  status,
  json: async () => body,
  text: async () => String(body),
})

/** The files of a directory, by relative path. */
const under = (files: FakeCommit, dir: string) =>
  Object.entries(files).filter(([path]) => path.startsWith(`${dir}/`))

function treeOf(files: FakeCommit) {
  const dirs = new Set(
    Object.keys(files).flatMap(path =>
      path
        .split('/')
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join('/')),
    ),
  )
  return [
    ...[...dirs].map(path => ({
      path,
      type: 'tree',
      mode: '040000',
      sha: sha(under(files, path)),
    })),
    ...Object.entries(files).map(([path, file]) => ({
      path,
      type: 'blob',
      mode: typeof file === 'string' ? '100644' : '120000',
      sha: sha(file),
      ...(typeof file === 'string' && { size: Buffer.byteLength(file) }),
    })),
  ]
}

/** GitHub's `status` of a comparison; -1 is a commit outside the history. */
function comparison(base: number, to: number): string {
  if (base < 0 || to < 0) return 'diverged'
  if (base === to) return 'identical'
  return base < to ? 'ahead' : 'behind'
}

/**
 * GitHub's REST API over in-memory commits of one repository, oldest first: the last one is the
 * head. `detached` commits are served by SHA but belong to no branch, as those of a fork.
 */
export function fakeGitHubRepository(
  repo: string,
  commits: Record<string, FakeCommit>,
  detached: Record<string, FakeCommit> = {},
) {
  const urls: string[] = []
  const history = Object.keys(commits)
  const all = { ...commits, ...detached }
  const root = `/repos/${repo}`
  const missing = answer(404, {})
  const routes: Record<string, (rest: string, ref: string | null) => GitHubResponse> = {
    commits: rest => {
      const commit = rest === 'HEAD' ? history.at(-1)! : rest
      return commit in all ? answer(200, { sha: commit }) : answer(422, {})
    },
    compare: rest => {
      const [base = '', to = ''] = rest.split('...')
      if (!(base in all) || !(to in all)) return missing
      return answer(200, { status: comparison(history.indexOf(base), history.indexOf(to)) })
    },
    'git/trees': rest =>
      rest in all ? answer(200, { truncated: false, tree: treeOf(all[rest]!) }) : missing,
    'git/blobs': rest => {
      const files = Object.values(all).flatMap(commit => Object.values(commit))
      const file = files.find(f => sha(f) === rest)
      if (typeof file !== 'string') return missing
      return answer(200, { encoding: 'base64', content: Buffer.from(file).toString('base64') })
    },
    contents: (rest, ref) => {
      const file = all[ref ?? '']?.[rest]
      return typeof file === 'string' ? answer(200, file) : missing
    },
  }
  const read = (path: string, ref: string | null): GitHubResponse => {
    const [, kind = '', rest = ''] = /^\/(git\/\w+|\w+)\/(.+)$/.exec(path) ?? []
    return routes[kind]?.(rest, ref) ?? missing
  }
  const fetch: GitHubFetch = async url => {
    urls.push(url)
    const { pathname, searchParams } = new URL(url)
    if (!pathname.toLowerCase().startsWith(root.toLowerCase())) return answer(404, {})
    return read(decodeURIComponent(pathname.slice(root.length)), searchParams.get('ref'))
  }
  return { fetch, urls }
}
