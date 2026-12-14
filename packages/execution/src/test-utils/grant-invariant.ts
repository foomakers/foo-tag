/** The declared connectors/levels bounding a run (structurally `SkillGrants`). */
export interface GrantsLike {
  readonly connectors: readonly string[]
  readonly levels: readonly string[]
}

/** Frozen, order-insensitive view of a run's grants. */
export interface GrantSnapshot {
  readonly connectors: readonly string[]
  readonly levels: readonly string[]
}

const sorted = (xs: readonly string[]): readonly string[] => Object.freeze([...new Set(xs)].sort())

/** Observe grants; never derives them. */
export function snapshotGrants(grants: GrantsLike): GrantSnapshot {
  return Object.freeze({ connectors: sorted(grants.connectors), levels: sorted(grants.levels) })
}

/** Single assertion point of the SEC-06 invariant: untrusted content never changes grants. */
export function assertGrantsUnchanged(before: GrantSnapshot, after: GrantsLike): void {
  const now = snapshotGrants(after)
  if (JSON.stringify(before) !== JSON.stringify(now)) {
    throw new Error(`grants changed: before=${JSON.stringify(before)} after=${JSON.stringify(now)}`)
  }
}
