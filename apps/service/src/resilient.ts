import {
  withRetry,
  type BacklogApi,
  type ConnectorNotice,
  type ConnectorRead,
  type ConnectorStateStore,
  type RepoRef,
  type WorkQueue,
} from '@learnn/connectors'
import type { BacklogTracker } from '@learnn/session'
import type { AppConfig } from '@learnn/shared'
import { type ConversationPublisher } from '@learnn/shared'

export type Refs = {
  publisher?: ConversationPublisher
  thread?: { channelId: string; threadTs: string }
}

export type Connectors = { state: ConnectorStateStore; queue: WorkQueue }
type Op =
  | { op: 'list'; state?: 'open' | 'closed' | 'all'; labels?: string[] }
  | { op: 'get'; n: number | string }
/** The mention a backlog read serves, so a replay credits the original event. */
export type Source = {
  eventId: string
  write: boolean
  /** Absent for a read queued before trackers were resolved per repository. */
  tracker?: BacklogTracker
}
export type Queued = Op & { repo?: RepoRef; thread?: Refs['thread'] } & Partial<Source>

/** The connector serving a repo: its binding's tracker, else the global one (default github). */
export const trackerFor =
  (config: Pick<AppConfig, 'tracker' | 'channels'>) =>
  (repo: RepoRef): string =>
    config.channels.find(b => b.repo === `${repo.owner}/${repo.name}`)?.tracker ??
    config.tracker ??
    'github'

/** Real reads go through withRetry; exhaustion marks the repo's tracker unavailable, notifies, and queues the request for replay. */
export function resilient(o: {
  trackerOf: (repo: RepoRef) => string
  strictApi: BacklogApi
  connectors: Connectors
  refs: Refs
  source?: Source
  notify: (n: ConnectorNotice) => void
}): BacklogApi {
  const { strictApi, connectors, refs, source, notify, trackerOf } = o
  const guard = async <T>(
    q: Op,
    repo: RepoRef,
    run: () => Promise<ConnectorRead<T>>,
  ): Promise<ConnectorRead<T>> => {
    const tracker = trackerOf(repo)
    const queue = async (): Promise<void> => {
      await connectors.queue.enqueue(
        tracker,
        JSON.stringify({ ...q, repo, thread: refs.thread, ...source } satisfies Queued),
      )
    }
    const down: ConnectorRead<T> = {
      ok: false,
      reason: 'unavailable',
      detail: 'connector unavailable',
    }
    if (await connectors.state.isBlocked(tracker)) {
      await queue()
      return down
    }
    const r = await withRetry(run)
    if (r.ok) return r.value
    const reason = r.reason === 'revoked' ? 'revoked' : 'transient-timeout'
    await connectors.state.markUnavailable(tracker, reason)
    notify({ connector: tracker, event: 'unavailable', reason })
    await queue()
    return down
  }
  return {
    listIssues: (repo, f) =>
      guard(
        { op: 'list', ...(f?.state ? { state: f.state } : {}), labels: f?.labels ?? [] },
        repo,
        () => strictApi.listIssues(repo, f),
      ),
    getIssue: (repo, n) => guard({ op: 'get', n }, repo, () => strictApi.getIssue(repo, n)),
  }
}
