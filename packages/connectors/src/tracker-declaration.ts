import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseTrackerId, isTrackerId, type TrackerId } from '@learnn/shared'

export type DeclaredTracker = TrackerId | 'none' | 'unreadable'

const WAY_OF_WORKING = ['.pair', 'adoption', 'tech', 'way-of-working.md']
const KNOWN = /\b(github|linear)\b/i

/** The tracker the cloned repository declares under `## Project Management`. Config read only; never throws, never guesses. */
export function readDeclaredTracker(repoRoot: string): DeclaredTracker {
  try {
    const path = join(repoRoot, ...WAY_OF_WORKING)
    if (!existsSync(path)) return 'none'
    const text = readFileSync(path, 'utf8')
    const section = /^#{1,6}\s*Project Management\s*$([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/im.exec(
      text,
    )
    if (!section) return 'none'
    const hits = new Set(
      (section[1] ?? '').match(new RegExp(KNOWN, 'gi'))?.map(m => m.toLowerCase()),
    )
    if (hits.size === 0) return 'none'
    if (hits.size > 1) return 'unreadable' // ambiguous: ask rather than guess
    const id = parseTrackerId([...hits][0] ?? '')
    return isTrackerId(id) ? id : 'unreadable'
  } catch {
    return 'unreadable'
  }
}
