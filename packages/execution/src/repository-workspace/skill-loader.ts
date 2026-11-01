/**
 * Clone-scoped skill loader (AC-4). Skills are discovered ONLY from the clone's
 * own skill paths (`.agents/skills`, `.claude/skills`); pi's automatic/global
 * discovery is disabled by construction — the loader never looks anywhere but
 * the roots it is given, and its `CloneSkillReader` seam is bound to the clone,
 * so a skill living in `$HOME` or another repository is never discovered.
 *
 * The clone content is untrusted: this step only enumerates and reads raw
 * manifests. Frontmatter is validated downstream (`skill-validator.ts`); nothing
 * here grants anything.
 */

/** The clone-relative skill roots pi loads, in precedence order. */
export const DEFAULT_SKILL_ROOTS: readonly string[] = ['.agents/skills', '.claude/skills']

/** The manifest file every skill directory carries. */
export const SKILL_MANIFEST = 'SKILL.md'

/**
 * A read seam over the clone's skill paths. Every implementation is bound to the
 * clone (a real one reads the per-job workspace, a fake holds an in-memory map),
 * so the loader structurally cannot reach outside it — automatic discovery of
 * global/home/other-repo skills is impossible, not merely switched off (AC-4).
 */
export interface CloneSkillReader {
  /**
   * Immediate child skill-directory names under a clone-relative `root`, or an
   * empty list when the root is absent. Entries outside the clone are never
   * returned.
   */
  listSkillDirs(root: string): Promise<string[]>
  /** The raw `SKILL.md` content for `<root>/<name>`, or `null` when absent. */
  readManifest(root: string, name: string): Promise<string | null>
}

/** A skill as found on disk, before frontmatter validation. */
export interface RawSkill {
  /** The directory name under the skill root (the on-disk identity). */
  readonly dir: string
  /** The clone-relative skill root it was found under. */
  readonly root: string
  /** The clone-relative manifest path, for error reporting. */
  readonly path: string
  /** The raw manifest content, or `null` when the directory has no `SKILL.md`. */
  readonly manifest: string | null
}

/**
 * Enumerate the clone's skills from the given roots only (default: pi's two
 * skill paths). Order follows the roots, then directory listing order; a later
 * root does not shadow an earlier one here — name collisions are a validation
 * concern (`skill-validator.ts`), reported, never silently resolved.
 */
export async function loadCloneSkills(
  reader: CloneSkillReader,
  roots: readonly string[] = DEFAULT_SKILL_ROOTS,
): Promise<RawSkill[]> {
  const skills: RawSkill[] = []
  for (const root of roots) {
    const dirs = await reader.listSkillDirs(root)
    for (const dir of dirs) {
      const manifest = await reader.readManifest(root, dir)
      skills.push({ dir, root, path: `${root}/${dir}/${SKILL_MANIFEST}`, manifest })
    }
  }
  return skills
}
