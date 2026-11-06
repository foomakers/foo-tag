/**
 * The `/out` file-check contract (AC-2, PRD S-AC1). Every file written to a
 * sandbox `/out` directory is checked — allowed format, size limit, secret
 * scan — before it can ever be attached. A secret-bearing file is withheld and
 * never leaves the sandbox.
 */

/** A file collected from the sandbox `/out` directory. */
export interface OutFile {
  readonly name: string
  readonly content: string
}

/** Drives the checks; supplied by configuration. */
export interface OutCheckConfig {
  /** Allowed file extensions, lowercase, without the dot (e.g. `['txt','md']`). */
  readonly allowedExtensions: readonly string[]
  /** Maximum file size in bytes (inclusive). */
  readonly maxBytes: number
}

/** Why a file was withheld from the result. */
export type SkipReason = 'disallowed-format' | 'oversize' | 'secret-detected'

/** A file that did not pass, with the surfaced reason (content never exposed). */
export interface SkippedFile {
  readonly name: string
  readonly reason: SkipReason
}

/** The classification of an `/out` set: passing files and withheld files. */
export interface OutCheckResult {
  readonly passed: readonly OutFile[]
  readonly skipped: readonly SkippedFile[]
}
