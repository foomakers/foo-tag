import { posix } from 'node:path'
import {
  MAX_PLUGIN_SKILLS,
  MAX_PLUGINS,
  MAX_SKILL_DESCRIPTION,
  marketplaceManifestSchema,
  type MarketplaceManifest,
  type MarketplacePlugin,
  type MarketplaceSkill,
} from '@learnn/shared'
import { encoded, field, githubReader, type GitHubSkillSource } from './skill-github.js'
import { SKILL_MANIFEST, type RawSkill } from './skill-loader.js'
import { validateSkills } from './skill-validator.js'

const MANIFEST = '.claude-plugin/marketplace.json'
type Entry = MarketplaceManifest['plugins'][number]

const MAX_SKILL_FILES = 500
const MAX_SKILL_BYTES = 10 * 1024 * 1024
/** GitHub asks for few requests at once. */
const PARALLEL_READS = 20
const COMMIT = /^[0-9a-f]{40}$/
const FAILURE = 'Cannot read the marketplace'

export type MarketplaceFailure =
  | 'unreadable'
  | 'unknown-commit'
  | 'no-manifest'
  | 'invalid-manifest'
  | 'too-large'

export type LoadedMarketplace =
  | { ok: true; commit: string; plugins: MarketplacePlugin[] }
  | { ok: false; reason: MarketplaceFailure }

class Refused extends Error {
  constructor(readonly reason: MarketplaceFailure) {
    super(FAILURE)
  }
}

interface TreeEntry {
  path: string
  type: string
  mode: string
  sha: string
  size?: number
}

type Get = ReturnType<typeof githubReader>

async function json(get: Get, path: string, reason: MarketplaceFailure): Promise<unknown> {
  const response = await get(path).catch(() => undefined)
  if (response && [404, 422].includes(response.status)) throw new Refused(reason)
  if (!response?.ok) throw new Refused('unreadable')
  return response.json()
}

/** A commit of the default branch: GitHub also serves those of forks, which nobody here approved. */
async function commitOf(get: Get, wanted: string | undefined): Promise<string> {
  const head = field(await json(get, '/commits/HEAD', 'unreadable'), 'sha')
  if (typeof head !== 'string' || !COMMIT.test(head)) throw new Refused('unreadable')
  if (wanted === undefined || wanted === head) return head
  const status = field(await json(get, `/compare/${wanted}...${head}`, 'unknown-commit'), 'status')
  if (status !== 'ahead') throw new Refused('unknown-commit')
  return wanted
}

async function treeAt(get: Get, commit: string): Promise<TreeEntry[]> {
  const body = await json(get, `/git/trees/${commit}?recursive=1`, 'unknown-commit')
  if (field(body, 'truncated')) throw new Refused('too-large')
  return field(body, 'tree') as TreeEntry[]
}

/** The text of a file at the commit; `null` when it is absent. */
async function textAt(get: Get, commit: string, path: string): Promise<string | null> {
  const url = `/contents/${encoded(path)}?ref=${commit}`
  const response = await get(url, 'application/vnd.github.raw+json').catch(() => undefined)
  if (response?.status === 404) return null
  if (!response?.ok) throw new Refused('unreadable')
  return response.text()
}

async function inBatches<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < items.length; i += PARALLEL_READS)
    results.push(...(await Promise.all(items.slice(i, i + PARALLEL_READS).map(work))))
  return results
}

const isFile = ({ type, mode }: TreeEntry) => type === 'blob' && mode.startsWith('100')

/** A `./` path in the repository, normalized; '' is its root. */
function insidePath(path: string): string | undefined {
  if (!path.startsWith('./') || path.split('/').includes('..')) return undefined
  return posix
    .normalize(path)
    .replace(/^\.?\/|\/$/g, '')
    .replace(/^\.$/, '')
}

function sourcePath({ source }: Entry, pluginRoot: string | undefined): string | undefined {
  if (typeof source !== 'string') return undefined
  if (source.includes('/')) return insidePath(source)
  // A bare name is a directory of the plugin root.
  const root =
    pluginRoot && insidePath(pluginRoot.startsWith('./') ? pluginRoot : `./${pluginRoot}`)
  return root === undefined || root === '' || source === '..' ? undefined : `${root}/${source}`
}

/** Where a plugin keeps its skills: `skills/`, or what an entry at the marketplace root lists. */
function skillDirs(entry: Entry, base: string, tree: readonly TreeEntry[]): string[] {
  const listed = base === '' && entry.skills ? [entry.skills].flat() : undefined
  const roots = listed?.map(insidePath) ?? [posix.join(base, 'skills')]
  const isSkill = (dir: string) => tree.some(e => e.path === `${dir}/${SKILL_MANIFEST}`)
  const children = (dir: string) =>
    tree.filter(e => e.type === 'tree' && posix.dirname(e.path) === dir).map(e => e.path)
  const dirs = roots.flatMap(root => {
    if (!root) return []
    return listed && isSkill(root) ? [root] : children(root)
  })
  return [...new Set(dirs)]
}

const filesIn = (tree: readonly TreeEntry[], dir: string) =>
  tree.filter(e => isFile(e) && e.path.startsWith(`${dir}/`))

function isTooLarge(tree: readonly TreeEntry[], dir: string): boolean {
  const files = filesIn(tree, dir)
  const bytes = files.reduce((sum, { size = 0 }) => sum + size, 0)
  return files.length > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES
}

type ReadText = (path: string) => Promise<string | null>

async function pluginOf(
  name: string,
  dirs: readonly string[],
  tree: readonly TreeEntry[],
  read: ReadText,
): Promise<MarketplacePlugin> {
  if (!dirs.length) return { name, skills: [], errors: [], unsupported: 'no-skills' }
  const fits = dirs.filter(dir => !isTooLarge(tree, dir))
  const raw = await inBatches(fits, async (dir): Promise<RawSkill> => {
    const path = `${dir}/${SKILL_MANIFEST}`
    // A link would point outside what the pin covers.
    const manifest = tree.some(e => e.path === path && isFile(e)) ? await read(path) : null
    return { dir: posix.basename(dir), root: posix.dirname(dir), path, manifest }
  })
  const { runnable, errors } = validateSkills(raw)
  const skills = runnable.map(({ name, path, frontmatter }): MarketplaceSkill => {
    const dir = posix.dirname(path)
    return {
      name,
      description: frontmatter.description.slice(0, MAX_SKILL_DESCRIPTION),
      dir,
      tree: tree.find(e => e.path === dir)?.sha ?? '',
      connectors: [...frontmatter.connectors],
      levels: [...frontmatter.levels],
    }
  })
  const oversized = dirs
    .filter(dir => !fits.includes(dir))
    .map(dir => ({
      skill: posix.basename(dir),
      reason: `more than ${MAX_SKILL_FILES} files or ${MAX_SKILL_BYTES / 1024 / 1024} MB`,
    }))
  const invalid = errors.map(({ skill, reason }) => ({ skill, reason }))
  return { name, skills, errors: [...invalid, ...oversized] }
}

function manifestOf(text: string | null) {
  if (text === null) throw new Refused('no-manifest')
  try {
    return marketplaceManifestSchema.parse(JSON.parse(text))
  } catch {
    throw new Refused('invalid-manifest')
  }
}

async function load(source: GitHubSkillSource, wanted: string | undefined) {
  const get = githubReader(source)
  const commit = await commitOf(get, wanted)
  const read: ReadText = path => textAt(get, commit, path)
  const { plugins: entries, metadata } = manifestOf(await read(MANIFEST))
  if (entries.length > MAX_PLUGINS) throw new Refused('too-large')
  const tree = await treeAt(get, commit)
  const found = entries.map(entry => {
    const base = sourcePath(entry, metadata?.pluginRoot)
    return { name: entry.name, dirs: base === undefined ? undefined : skillDirs(entry, base, tree) }
  })
  if (found.flatMap(p => p.dirs ?? []).length > MAX_PLUGIN_SKILLS) throw new Refused('too-large')
  const plugins: MarketplacePlugin[] = []
  for (const { name, dirs } of found)
    plugins.push(
      dirs
        ? await pluginOf(name, dirs, tree, read)
        : { name, skills: [], errors: [], unsupported: 'external-source' },
    )
  return { commit, plugins }
}

/** The plugins of a marketplace at a commit of its default branch, by default the head. */
export async function loadMarketplace(
  source: GitHubSkillSource,
  commit?: string,
): Promise<LoadedMarketplace> {
  try {
    return { ok: true, ...(await load(source, commit)) }
  } catch (error) {
    return { ok: false, reason: error instanceof Refused ? error.reason : 'unreadable' }
  }
}

interface NameChanges {
  added: string[]
  dropped: string[]
}

export interface MarketplaceDiff extends NameChanges {
  /** Plugins on both sides whose skills differ. */
  changed: ({ plugin: string; changed: string[] } & NameChanges)[]
}

function compare<T extends { name: string }>(before: readonly T[], after: readonly T[]) {
  const missing = (from: readonly T[], to: readonly T[]) =>
    from.filter(a => !to.some(b => b.name === a.name)).map(a => a.name)
  return { added: missing(after, before), dropped: missing(before, after) }
}

/** What moving the pin changes. A plugin that can no longer be enabled counts as dropped. */
export function diffMarketplace(
  before: readonly MarketplacePlugin[],
  after: readonly MarketplacePlugin[],
): MarketplaceDiff {
  const usable = (plugins: readonly MarketplacePlugin[]) => plugins.filter(p => !p.unsupported)
  const [old, next] = [usable(before), usable(after)]
  const changed = next.flatMap(({ name, skills }) => {
    const previous = old.find(p => p.name === name)?.skills
    if (!previous) return []
    const edited = skills.filter(s => previous.some(p => p.name === s.name && p.tree !== s.tree))
    const change = { ...compare(previous, skills), changed: edited.map(s => s.name) }
    const differs = change.added.length + change.dropped.length + change.changed.length > 0
    return differs ? [{ plugin: name, ...change }] : []
  })
  return { ...compare(old, next), changed }
}

export interface SkillFile {
  /** Relative to the skill's directory. */
  path: string
  content: Uint8Array
  executable?: boolean
}

/** Reads skill directories at a pinned commit. Links are left out. */
export async function skillFilesAt(source: GitHubSkillSource, commit: string) {
  const get = githubReader(source)
  const tree = await treeAt(get, commit)
  return async (dir: string): Promise<SkillFile[]> => {
    const files = filesIn(tree, dir)
    if (!files.length) throw new Error(FAILURE)
    return inBatches(files, async ({ path, sha, mode }) => {
      const content = field(await json(get, `/git/blobs/${sha}`, 'unreadable'), 'content')
      if (typeof content !== 'string') throw new Error(FAILURE)
      return {
        path: path.slice(dir.length + 1),
        content: Buffer.from(content, 'base64'),
        executable: mode === '100755',
      }
    })
  }
}
