// Tags-only versioning (no changesets while deploy is manual from main — per
// decision-log/2026-10-27-tech-stack-initial). Annotated tags look like `v1.2.3`.

export type Bump = 'major' | 'minor' | 'patch'

export interface SemVer {
  major: number
  minor: number
  patch: number
}

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/

export function parseTag(tag: string): SemVer | null {
  const m = TAG_RE.exec(tag.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

export function formatTag(v: SemVer): string {
  return `v${v.major}.${v.minor}.${v.patch}`
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

/** The highest valid semver tag in the list, or null when there is none. */
export function latestTag(tags: readonly string[]): string | null {
  const parsed = tags
    .map(t => ({ tag: t, v: parseTag(t) }))
    .filter((x): x is { tag: string; v: SemVer } => x.v !== null)
  if (parsed.length === 0) return null
  parsed.sort((a, b) => compareSemVer(a.v, b.v))
  return parsed[parsed.length - 1]!.tag
}

function bumped(v: SemVer, bump: Bump): SemVer {
  if (bump === 'major') return { major: v.major + 1, minor: 0, patch: 0 }
  if (bump === 'minor') return { major: v.major, minor: v.minor + 1, patch: 0 }
  return { major: v.major, minor: v.minor, patch: v.patch + 1 }
}

/**
 * The next tag given the existing tags and a bump. With no prior tag, seed from
 * the package version (also `vX.Y.Z`-shaped once prefixed) bumped by the same rule.
 */
export function computeNextTag(tags: readonly string[], bump: Bump, seedVersion: string): string {
  const latest = latestTag(tags)
  const base = latest ? parseTag(latest) : parseTag(`v${seedVersion}`)
  if (!base) throw new Error(`cannot derive a version from seed "${seedVersion}" or existing tags`)
  return formatTag(bumped(base, bump))
}

/** The tag immediately preceding `current` by semver order, or null when none. */
export function previousTag(tags: readonly string[], current: string): string | null {
  const cur = parseTag(current)
  if (!cur) return null
  const earlier = tags
    .map(parseTag)
    .filter((v): v is SemVer => v !== null && compareSemVer(v, cur) < 0)
  if (earlier.length === 0) return null
  earlier.sort(compareSemVer)
  return formatTag(earlier[earlier.length - 1]!)
}
