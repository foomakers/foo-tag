import { setTimeout as sleep } from 'node:timers/promises'
import { PATCH_ATTRIBUTES } from '../repository-workspace/patch.js'
import { hashOf } from '../repository-workspace/save-patch.js'
import type { FetchLike } from './anthropic-managed-agents.js'
import { ManagedAgentsSessionError } from './sdk.js'

export const PATCH_MOUNT = '/changes.patch'

const privateGit = `cd "$(git rev-parse --show-toplevel)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1
git init -q --bare --template= "$tmp/git"
export GIT_DIR="$tmp/git" GIT_WORK_TREE="$PWD"
mkdir -p "$GIT_DIR/info"
echo '${PATCH_ATTRIBUTES}' > "$GIT_DIR/info/attributes"`

/** Only service-generated constants and a validated GitHub SHA enter the command. */
export function restoreCommand(baseCommit: string, patch: string) {
  return [
    'set -eo pipefail',
    '(',
    `test "$(git rev-parse HEAD)" = ${baseCommit}`,
    `patch=/mnt/session/uploads${PATCH_MOUNT}`,
    `test "$(sha256sum < "$patch" | cut -c1-64)" = ${hashOf(patch)}`,
    privateGit,
    'git apply --binary --whitespace=nowarn "$patch"',
    ')',
  ].join('\n')
}

/** Build a private index from the original tree, including subsequent local commits.
 * The only stdout is the digest. Patch bytes never pass through a model message. */
export function captureCommand(baseCommit: string, file: string, maxBytes: number) {
  if (!/^[0-9a-f]{40}$/.test(baseCommit) || !Number.isSafeInteger(maxBytes)) throw invalid()
  return `set -euo pipefail
${privateGit}
export GIT_ALTERNATE_OBJECT_DIRECTORIES="$PWD/.git/objects"
test ! -L .git
test -d .git
test -x .git
test ! -L .git/info
if test -e .git/info; then
  test -d .git/info
  test -x .git/info
  test ! -L .git/info/exclude
  if test -e .git/info/exclude; then
    test -f .git/info/exclude
    cp .git/info/exclude "$GIT_DIR/info/exclude"
  fi
fi
git read-tree ${baseCommit}
git ls-files -ci -z --exclude-standard | git update-index --skip-worktree -z --stdin
git add --all -- . ':(exclude,glob)**/.env*' ':(exclude,glob)**/.env*/**'
git ls-files --stage > "$tmp/staged"
if grep -q '^160000 ' "$tmp/staged"; then exit 1; fi
git diff --cached --binary --no-renames --no-ext-diff --no-textconv ${baseCommit} -- > "$tmp/patch"
test "$(wc -c < "$tmp/patch")" -le ${maxBytes}
sha256sum < "$tmp/patch" | cut -c1-64
if test -s "$tmp/patch"; then cp "$tmp/patch" /mnt/session/outputs/${file}; fi`
}

const invalid = () => new ManagedAgentsSessionError('Unverified patch file')

function fileId(id: unknown) {
  if (typeof id !== 'string' || !/^file_[A-Za-z0-9_-]+$/.test(id)) throw invalid()
  return id
}

export async function uploadPatch(request: FetchLike, patch: string) {
  const body = new FormData()
  body.append('file', new Blob([patch], { type: 'text/plain' }), 'changes.patch')
  body.append('expires_in_seconds', '3600')
  const response = await request('/v1/files', { method: 'POST', body })
  return fileId(((await response.json()) as { id?: unknown }).id)
}

interface Output {
  id: unknown
  filename: string
  scope?: { type: string; id: string }
  downloadable: boolean
  size_bytes: number
}

async function findOutput(request: FetchLike, sessionId: string, file: string) {
  const query = new URLSearchParams({ scope_id: sessionId })
  const seen = new Set<string>()
  for (;;) {
    const response = await request(`/v1/files?${query}`)
    const { data, next_page: next } = (await response.json()) as {
      data: Output[]
      next_page?: string
    }
    const item = data.find(entry => entry.filename === file)
    if (item) return item
    if (next == null) return
    if (typeof next !== 'string' || !next || seen.has(next)) throw invalid()
    seen.add(next)
    query.set('page', next)
  }
}

/** Session outputs may only appear a few seconds after the turn ends. */
export async function downloadPatch(
  request: FetchLike,
  sessionId: string,
  { file, digest, maxBytes }: { file: string; digest: string; maxBytes: number },
) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw invalid()
  if (digest === hashOf('')) return null
  for (const delay of [0, 500, 1000, 2000]) {
    if (delay) await sleep(delay)
    const entry = await findOutput(request, sessionId, file)
    if (!entry) continue
    const size = checkedSize(entry, sessionId, maxBytes)
    const { body } = await request(`/v1/files/${fileId(entry.id)}/content`)
    if (!body) throw invalid()
    const patch = await readBounded(body, size)
    if (hashOf(patch) !== digest) throw invalid()
    return patch
  }
  throw invalid()
}

function checkedSize(
  { scope, downloadable, size_bytes: size }: Output,
  sessionId: string,
  maxBytes: number,
) {
  if (scope?.type !== 'session' || scope.id !== sessionId || downloadable !== true) throw invalid()
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) throw invalid()
  return size
}

async function readBounded(body: AsyncIterable<Uint8Array>, size: number) {
  const buffer = Buffer.alloc(size)
  let offset = 0
  for await (const chunk of body) {
    if (offset + chunk.length > size) throw invalid()
    buffer.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== size) throw invalid()
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
}
