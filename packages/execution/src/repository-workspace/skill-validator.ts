/**
 * Skill frontmatter validation and collision detection (AC-2, collision edge).
 *
 * Fail-closed: a skill with missing or invalid frontmatter is excluded from the
 * runnable set with a structured, named error, and can never be run. The clone
 * content is untrusted — declared connectors/levels are carried through for the
 * grant boundary (enforced elsewhere, #55) but never widen anything here.
 *
 * Name collisions across skill dirs are an ambiguity: every skill sharing the
 * contested name is excluded with one error, so nothing runs for that name.
 */
import type { RepoRef, RestGitHubReadApi } from '@learnn/connectors'
import {
  DEFAULT_SKILL_ROOTS,
  SKILL_MANIFEST,
  loadCloneSkills,
  type CloneSkillReader,
  type RawSkill,
} from './skill-loader.js'

/** The validated frontmatter of a runnable skill. */
export interface SkillFrontmatter {
  readonly name: string
  readonly description: string
  /** Declared connectors bounding the run's grants (enforced by #55); may be empty. */
  readonly connectors: readonly string[]
  /** Declared levels bounding the run's grants (enforced by #55); may be empty. */
  readonly levels: readonly string[]
}

/** A skill that passed validation and is runnable. */
export interface Skill {
  /** The name used to run it (the frontmatter `name`). */
  readonly name: string
  /** The clone-relative manifest path. */
  readonly path: string
  readonly frontmatter: SkillFrontmatter
}

/** Why a skill was excluded from the runnable set. */
export interface SkillError {
  /** The name or directory the error is about. */
  readonly skill: string
  /** The clone-relative manifest path, when known. */
  readonly path?: string
  readonly reason: string
}

/** The outcome of validating a loaded skill set. */
export interface SkillSet {
  readonly runnable: readonly Skill[]
  readonly errors: readonly SkillError[]
  /** The catalogue could not be loaded; the empty set says nothing about the repository. */
  readonly unavailable?: boolean
}

/**
 * Validate a loaded skill set: parse and check each frontmatter, then exclude
 * every name collision. The result is deterministic and safe to resolve a
 * command against.
 */
export async function loadSkills(
  reader: CloneSkillReader,
  roots?: readonly string[],
): Promise<SkillSet> {
  return validateSkills(await loadCloneSkills(reader, roots))
}

export function validateSkills(raw: readonly RawSkill[]): SkillSet {
  const candidates: Skill[] = []
  const errors: SkillError[] = []

  for (const skill of raw) {
    const parsed = parseSkill(skill)
    if (parsed.ok) candidates.push(parsed.skill)
    else errors.push(parsed.error)
  }

  return excludeCollisions(candidates, errors)
}

interface ParseOk {
  readonly ok: true
  readonly skill: Skill
}
interface ParseErr {
  readonly ok: false
  readonly error: SkillError
}

function parseSkill(raw: RawSkill): ParseOk | ParseErr {
  const id = raw.dir
  if (raw.manifest === null) {
    return { ok: false, error: { skill: id, path: raw.path, reason: 'missing SKILL.md manifest' } }
  }
  const frontmatter = extractFrontmatter(raw.manifest)
  if (frontmatter === null) {
    return {
      ok: false,
      error: { skill: id, path: raw.path, reason: 'missing or malformed frontmatter block' },
    }
  }
  const name = frontmatter['name']
  if (typeof name !== 'string' || name.trim() === '') {
    return {
      ok: false,
      error: { skill: id, path: raw.path, reason: 'frontmatter is missing a non-empty "name"' },
    }
  }
  const description = frontmatter['description']
  if (typeof description !== 'string' || description.trim() === '') {
    return {
      ok: false,
      error: {
        skill: name.trim(),
        path: raw.path,
        reason: 'frontmatter is missing a non-empty "description"',
      },
    }
  }
  return {
    ok: true,
    skill: {
      name: name.trim(),
      path: raw.path,
      frontmatter: {
        name: name.trim(),
        description: description.trim(),
        connectors: toStringList(frontmatter['connectors']),
        levels: toStringList(frontmatter['levels']),
      },
    },
  }
}

function excludeCollisions(candidates: readonly Skill[], errors: SkillError[]): SkillSet {
  const byName = new Map<string, Skill[]>()
  for (const skill of candidates) {
    const group = byName.get(skill.name)
    if (group === undefined) byName.set(skill.name, [skill])
    else group.push(skill)
  }

  const runnable: Skill[] = []
  const allErrors = [...errors]
  for (const [name, group] of byName) {
    const first = group[0]
    if (group.length === 1 && first !== undefined) runnable.push(first)
    else {
      allErrors.push({
        skill: name,
        reason: `ambiguous skill name "${name}" across ${group.length} skill dirs (${group
          .map(s => s.path)
          .join(', ')})`,
      })
    }
  }
  return { runnable, errors: allErrors }
}

type RawFrontmatter = Record<string, string | string[]>

/**
 * Extract and parse a leading YAML frontmatter block (`---` fenced). Supports
 * scalar `key: value` (optionally quoted) and flow sequences `key: [a, b]` — the
 * shape skill manifests use. Returns `null` when no well-formed block is present.
 */
function extractFrontmatter(manifest: string): RawFrontmatter | null {
  const normalized = manifest.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(normalized)
  if (match === null) return null
  const body = match[1] ?? ''
  const result: RawFrontmatter = {}
  for (const line of body.split(/\r?\n/)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = line.slice(0, colon).trim()
    if (key === '') continue
    const value = line.slice(colon + 1).trim()
    result[key] = parseScalarOrList(value)
  }
  return Object.keys(result).length === 0 ? null : result
}

function parseScalarOrList(value: string): string | string[] {
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map(item => unquote(item.trim()))
  }
  return unquote(value)
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1)
    }
  }
  return value
}

function toStringList(value: string | string[] | undefined): string[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value.filter(item => item !== '') : value === '' ? [] : [value]
}

/** Validate the manifests from exactly the tree that will be mounted in the sandbox. */
export async function repositorySkills(
  github: Pick<RestGitHubReadApi, 'getRemoteHead' | 'listFiles' | 'readFile'>,
  repo: RepoRef,
) {
  const head = await github.getRemoteHead(repo)
  if (!head.ok) throw new Error('Repository revision unavailable')
  const commit = head.value
  const files = await github.listFiles(repo, commit)
  if (!files.ok) throw new Error('Repository tree unavailable')
  const manifests: RawSkill[] = []
  for (const path of files.value) {
    const [parent, folder, dir, file, extra] = path.split('/')
    const root = `${parent}/${folder}`
    if (
      !DEFAULT_SKILL_ROOTS.includes(root) ||
      !dir ||
      file !== SKILL_MANIFEST ||
      extra !== undefined
    )
      continue
    const content = await github.readFile(repo, path, commit)
    if (!content.ok) throw new Error('Repository skill unavailable')
    manifests.push({ dir, root, path, manifest: content.value })
  }
  const adoption = '.pair/adoption/tech/way-of-working.md'
  const githubTracker =
    files.value.includes(adoption) && (await declaresGitHub(github, repo, commit, adoption))
  return { commit, skills: validateSkills(manifests), githubTracker }
}

/** Only an explicit declaration at the mounted commit permits GitHub issue updates. */
async function declaresGitHub(
  github: Pick<RestGitHubReadApi, 'readFile'>,
  repo: RepoRef,
  commit: string,
  path: string,
) {
  const file = await github.readFile(repo, path, commit)
  return file.ok && declaresGitHubTracker(file.value)
}

export function declaresGitHubTracker(adoption: string): boolean {
  const section = adoption.split(/^## Project Management\s*$/m)[1]?.split(/^## /m)[0]
  return /^- GitHub (Projects|Issues) is adopted for project management\b/m.test(section ?? '')
}
