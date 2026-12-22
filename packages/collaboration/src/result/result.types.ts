/**
 * The typed final-result model (AC-1). Pure presentation: it lists the tools a
 * run read, the writes it made, and links to the issues those writes touched.
 * No channel call, no persistence, no secret material enters this model.
 */

/** A link to an issue the run created or updated (supplied by refinement, #29). */
export interface IssueLink {
  readonly title: string
  readonly url: string
}

/** A write the run made, optionally carrying the issue it created/updated. */
export interface WriteRecord {
  readonly summary: string
  /** Set by the refinement writer only after the tracker confirms the update. */
  readonly kind?: 'refinement.issue-updated'
  readonly issue?: IssueLink
}

/** The run's structured output as consumed by the builder (session contract). */
export interface RunOutcome {
  /** One-line human summary of what the run did. */
  readonly summary: string
  /** Names of the tools the run read from. */
  readonly toolsRead: readonly string[]
  /** The writes the run made, each with an optional issue link. */
  readonly writes: readonly WriteRecord[]
}

/** The composed final-result model posted once in the thread. */
export interface FinalResult {
  readonly summary: string
  readonly toolsRead: readonly string[]
  readonly writes: readonly WriteRecord[]
  /** Flattened, de-duplicated links of every issue a write touched. */
  readonly issueLinks: readonly IssueLink[]
}
