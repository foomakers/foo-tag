import type { AttachedFile, SlackResultPublisher } from '@learnn/slack'
import type { FinalResult } from './result.types.js'
import type { PublishLedger } from './publish-ledger.js'
import {
  renderFinalResult,
  renderPublishFailure,
  renderSaveFailure,
  type WithheldFile,
} from './render.js'

/** The verified-save outcome the coordinator orders before any post (integrity port). */
export type SaveResult =
  | { readonly verified: true }
  | { readonly verified: false; readonly reason: string }

/** Saves the run output + workspace with a verified manifest (integrity contract). */
export interface ResultSaver {
  save(): Promise<SaveResult>
}

/** What the single publish point needs for one run. */
export interface PublishInput {
  readonly teamId?: string
  readonly runId: string
  readonly channelId: string
  readonly threadTs: string
  readonly result: FinalResult
  /** `/out` files that already passed the checks — withheld files are absent. */
  readonly files: readonly AttachedFile[]
  /** Files withheld by the checks, surfaced with their reason (AC-2). */
  readonly withheld?: readonly WithheldFile[]
}

/** The collaborators the coordinator composes through their contracts. */
export interface PublishDeps {
  readonly saver: ResultSaver
  readonly publisher: SlackResultPublisher
  readonly ledger: PublishLedger
}

/** Terminal outcome of the single publish point. */
export type PublishOutcome =
  | { readonly status: 'published' }
  | { readonly status: 'already-published' }
  | { readonly status: 'save-failed'; readonly reason: string }
  | { readonly status: 'publish-failed'; readonly reason: string }

/**
 * The single, coalesced publish point (AC-1, AC-3, AC-4). It enforces the order
 * — a verified save before any post — publishes exactly once per run (re-delivery
 * collapses to one message), and on save/verify or upload failure surfaces the
 * failure in the thread while never claiming "done".
 */
export async function publishFinalResult(
  input: PublishInput,
  deps: PublishDeps,
): Promise<PublishOutcome> {
  if (deps.ledger.has(input.runId)) {
    deps.ledger.retryMeasurement?.(input.runId)
    return { status: 'already-published' }
  }

  const save = await deps.saver.save()
  if (!save.verified) {
    await deps.publisher.publishResult({
      channelId: input.channelId,
      threadTs: input.threadTs,
      text: renderSaveFailure(save.reason),
      files: [],
    })
    return { status: 'save-failed', reason: save.reason }
  }

  try {
    const delivered = await deps.publisher.publishResult({
      channelId: input.channelId,
      threadTs: input.threadTs,
      text: renderFinalResult(input.result, input.withheld ?? []),
      files: input.files,
    })
    if (delivered === false)
      return { status: 'publish-failed', reason: 'Result message was deleted' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // The single publish point owns once-only (AC-1) across the post/upload
    // boundary. If the final-result message was already posted before the
    // upload failed, record the run so a re-delivery never posts a second
    // final-result message — regardless of whether the publisher is atomic.
    // A failure with nothing posted leaves the ledger absent so a retry re-posts.
    if (messageWasPosted(error)) deps.ledger.record(input.runId)
    await deps.publisher.publishResult({
      channelId: input.channelId,
      threadTs: input.threadTs,
      text: renderPublishFailure(reason),
      files: [],
    })
    return { status: 'publish-failed', reason }
  }

  deps.ledger.record(input.runId, updatedRefinement(input))
  return { status: 'published' }
}

function updatedRefinement(input: PublishInput) {
  const { teamId, channelId, threadTs } = input
  if (
    teamId &&
    input.result.writes.some(write => write.kind === 'refinement.issue-updated' && write.issue)
  )
    return { teamId, channelId, threadTs }
  return undefined
}

/**
 * True when a publish error reports that the final-result message was already
 * posted before the upload failed (the real BoltSlackResultPublisher posts, then
 * uploads). Such errors carry `posted: true`; an atomic failure where nothing was
 * posted does not, so the once-only marker is recorded only when a message exists.
 */
function messageWasPosted(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'posted' in error &&
    (error as { posted?: unknown }).posted === true
  )
}
