import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseTrackerId, isTrackerId, type TrackerId } from '@learnn/shared'

export type DeclaredTracker = TrackerId | 'none' | 'unreadable'

const WAY_OF_WORKING = ['.pair', 'adoption', 'tech', 'way-of-working.md']
const HEADING = /^(#{1,6})\s*Project Management\s*$/im
// KB grammar: "<Tool> [Projects|Issues] is adopted for project management" or a `pm-tool` key.
const ADOPTED = /^[\s\-*]*(.+?)\s+is adopted for project management\b/gim
const PM_TOOL = /^[\s\-*]*`?pm-tool`?\s*[:=]\s*`?([\w-]+)`?/gim

/** The `## Project Management` section, subsections included, up to the next heading of equal or higher level. */
function section(text: string): string | undefined {
  const m = HEADING.exec(text)
  if (!m) return undefined
  const rest = text.slice(m.index + m[0].length)
  const end = new RegExp(`^#{1,${m[1]!.length}}\\s`, 'm').exec(rest)
  return end ? rest.slice(0, end.index) : rest
}

/** The tracker a way-of-working text declares. Pure; never guesses. */
export function parseDeclaredTracker(text: string): DeclaredTracker {
  const body = section(text)?.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1.*$/gm, '') // fenced examples are never read
  if (body === undefined) return 'none'
  const names = [
    ...[...body.matchAll(ADOPTED)].map(m => (m[1] ?? '').replace(/\s+(projects|issues)$/i, '')),
    ...[...body.matchAll(PM_TOOL)].map(m => (m[1] ?? '').replace(/-(projects|issues)$/i, '')), // KB aliases: github-projects
  ]
  if (names.length === 0) return 'none'
  const known = new Set<TrackerId>()
  let other = false
  for (const n of names) {
    const id = parseTrackerId(n)
    if (isTrackerId(id)) known.add(id)
    else other = true
  }
  if (known.size === 0) return 'none'
  if (known.size > 1 || other) return 'unreadable' // ambiguous: ask rather than guess
  return [...known][0]!
}

/** The tracker the cloned repository declares. Config read only; never throws. */
export function readDeclaredTracker(repoRoot: string): DeclaredTracker {
  try {
    const path = join(repoRoot, ...WAY_OF_WORKING)
    return existsSync(path) ? parseDeclaredTracker(readFileSync(path, 'utf8')) : 'none'
  } catch {
    return 'unreadable'
  }
}

/** The declared tracker when it is one of the supported ones; undefined for none/unreadable/other. */
export function declaredTrackerOf(repoRoot: string): 'github' | 'linear' | undefined {
  const d = readDeclaredTracker(repoRoot)
  return d === 'github' || d === 'linear' ? d : undefined
}
