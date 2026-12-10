import type { CloneSkillReader } from '../repository-workspace/skill-loader.js'

/** A clone layout for the fake: `root → { skillDir → manifest | null }`. */
export type FakeCloneLayout = Record<string, Record<string, string | null>>

/**
 * In-memory `CloneSkillReader` for unit tests. It only ever exposes the layout
 * it is given, so — like a real clone-bound reader — it cannot reach a skill
 * outside the clone: a root not in the layout lists nothing (AC-4).
 */
export class InMemoryCloneSkillReader implements CloneSkillReader {
  constructor(private readonly layout: FakeCloneLayout) {}

  async listSkillDirs(root: string): Promise<string[]> {
    const dirs = this.layout[root]
    return dirs === undefined ? [] : Object.keys(dirs)
  }

  async readManifest(root: string, name: string): Promise<string | null> {
    const dirs = this.layout[root]
    if (dirs === undefined) return null
    const manifest = dirs[name]
    return manifest === undefined ? null : manifest
  }
}
