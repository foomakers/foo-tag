import { presentRestore } from '@learnn/collaboration'
import {
  PromptDeliveryUnknownError,
  SessionUnavailableError,
  type SandboxJob,
  type SandboxProvider,
  type SandboxResult,
  type StartJobRequest,
} from '@learnn/execution'
import {
  autoStopMinutesOf,
  type Logger,
  type SandboxSnapshot,
  type ThreadKey,
  type ThreadSandbox,
  type ThreadSandboxRepository,
} from '@learnn/shared'
import { jobKey } from './job-key.js'

/** Anthropic keeps a session's files for 30 days from its start, whatever its activity. */
const SESSION_FILES_MS = 30 * 24 * 60 * 60_000

/** Characters of one result, and how many of a thread's results, a new sandbox is told. */
const RESULT_CAP = 4_000
const RESULTS_KEPT = 5

export interface ThreadSandboxes {
  store: ThreadSandboxRepository
  /** Managed session stopped outside its original worker. */
  capture?: (
    thread: ThreadKey,
    sandbox: Pick<ThreadSandbox, 'sandboxId' | 'commit'> & { repo?: string },
  ) => Promise<void>
  /** Whether a run of the thread goes on in another invocation. */
  busy?: (thread: ThreadKey) => Promise<boolean>
  now?: () => number
}

export type ResumePlan = 'same-sandbox' | 'same-session' | 'new-sandbox'

/** Where the thread's next run goes. A record still `active` belongs to a crashed run. */
export function planResume(sandbox: ThreadSandbox | undefined, now: number): ResumePlan {
  if (sandbox?.state !== 'idle' || !sandbox.snapshot) return 'new-sandbox'
  const { agent, startedAt, lastRunEndedAt = startedAt, snapshot } = sandbox
  if (agent === 'managed-agents')
    return now - startedAt < SESSION_FILES_MS ? 'same-session' : 'new-sandbox'
  const idleMs = autoStopMinutesOf(snapshot) * 60_000
  return now - lastRunEndedAt < idleMs ? 'same-sandbox' : 'new-sandbox'
}

/** The state as shown: an idle sandbox past its time has stopped. */
export const sandboxState = (sandbox: ThreadSandbox, now: number): ThreadSandbox['state'] =>
  sandbox.state === 'idle' && planResume(sandbox, now) === 'new-sandbox' ? 'stopped' : sandbox.state

export async function currentState(
  { store, now = Date.now }: ThreadSandboxes,
  conversation: string,
): Promise<ThreadSandbox['state'] | 'none'> {
  const sandbox = await store.get(conversation)
  return sandbox ? sandboxState(sandbox, now()) : 'none'
}

/** Records the end of a thread's sandbox; with an id, only while it is still the thread's. */
export async function endSandbox(
  store: ThreadSandboxRepository,
  conversation: string,
  sandboxId?: string,
): Promise<void> {
  const sandbox = await store.get(conversation)
  if (!sandbox || (sandboxId !== undefined && sandbox.sandboxId !== sandboxId)) return
  if (sandbox.state !== 'stopped') await store.put({ ...sandbox, state: 'stopped' })
}

/** At the start of the process that owns the containers: those from before are nobody's. */
export async function endCrashedSandboxes(
  store: ThreadSandboxRepository,
  remove: (sandboxId: string) => Promise<void>,
): Promise<void> {
  for (const { agent, conversation, sandboxId, state } of await store.list()) {
    if (agent === 'managed-agents' || state === 'stopped') continue
    await remove(sandboxId).catch(() => undefined)
    await endSandbox(store, conversation)
  }
}

const withoutNotice = ({ notice: _notice, ...sandbox }: ThreadSandbox): ThreadSandbox => sandbox

function completedRestore(
  status: SandboxResult['status'] | undefined,
  pendingPatch: ThreadSandbox['pendingPatch'],
) {
  return status === 'completed' && pendingPatch ? { pendingPatch } : {}
}

const pendingCaptureRecord = (pending: SandboxResult['patchCapturePending'], at: number) =>
  pending ? { agent: 'managed-agents' as const, capturePendingUntil: at } : {}

/** A run of the thread's sandbox ended: idle when it is kept, with the result a later one is told. */
export async function recordRunEnd(
  { store, now = Date.now }: ThreadSandboxes,
  conversation: string,
  sandboxId: string,
  {
    kept,
    output = '',
    status,
    patchCapturePending,
  }: Partial<Pick<SandboxResult, 'kept' | 'output' | 'status' | 'patchCapturePending'>> = {},
): Promise<void> {
  const running = await store.get(conversation)
  // Another run may have replaced it meanwhile.
  if (running?.sandboxId !== sandboxId) return
  const { pendingPatch, ...sandbox } = withoutNotice(running)
  const at = now()
  const text = output.trim().slice(0, RESULT_CAP)
  const results = text ? [...sandbox.results, { at, text }].slice(-RESULTS_KEPT) : sandbox.results
  const state = kept && sandbox.snapshot ? 'idle' : 'stopped'
  await store.put({
    ...sandbox,
    ...kept,
    state,
    lastRunEndedAt: at,
    results,
    ...completedRestore(status, pendingPatch),
    ...pendingCaptureRecord(patchCapturePending, at),
  })
}

/** Ends a sandbox that waits for the thread's next run; false when there is none. */
export async function stopIdleSandbox(
  {
    sandboxes: { store, capture, now = Date.now },
    stop,
  }: { sandboxes: ThreadSandboxes; stop: (sandboxId: string) => Promise<void> },
  thread: ThreadKey,
): Promise<boolean> {
  const conversation = jobKey(thread)
  const sandbox = await store.get(conversation)
  if (!sandbox) return false
  if (sandbox.agent === 'managed-agents')
    return stopManagedSandbox({ store, ...(capture && { capture }), now }, thread, sandbox)
  if (sandboxState(sandbox, now()) !== 'idle') return false
  if (sandbox.agent === 'pi') await stop(sandbox.sandboxId).catch(() => undefined)
  await endSandbox(store, conversation, sandbox.sandboxId)
  return true
}

/** The stop and close handlers can run on different workers. Reserve the
 * teardown against the exact record; a failed claim becomes retryable. */
async function stopManagedSandbox(
  { store, capture, now = Date.now }: ThreadSandboxes,
  thread: ThreadKey,
  sandbox: ThreadSandbox,
) {
  const at = now()
  if (sandboxState(sandbox, at) !== 'idle' && !captureIsDue(sandbox, at)) return false
  const claimed = { ...sandbox, state: 'stopped' as const, capturePendingUntil: at + 5 * 60_000 }
  if (!(await store.replaceIfCurrent(sandbox, claimed))) return false
  try {
    await capture?.(thread, sandbox)
  } catch (error) {
    await store.replaceIfCurrent(claimed, { ...claimed, capturePendingUntil: at })
    throw error
  }
  await store.replaceIfCurrent(claimed, withoutCapture(claimed))
  return true
}

const withoutCapture = ({
  capturePendingUntil: _capture,
  ...sandbox
}: ThreadSandbox): ThreadSandbox => sandbox

const captureIsDue = (sandbox: ThreadSandbox, at: number) =>
  sandbox.state === 'stopped' &&
  sandbox.capturePendingUntil !== undefined &&
  sandbox.capturePendingUntil <= at

type Start = SandboxProvider['startJob']
/** Opens the sandbox of one run through its provider's `startJob`. */
export type OpenSandbox = (request: StartJobRequest, provider: Start) => Promise<SandboxJob>

interface ThreadRun {
  conversation: string
  snapshot?: SandboxSnapshot | undefined
  /** What a sandbox without memory of the thread is told. */
  context?: string | undefined
  logger: Logger
}

/** The request that continues the thread's sandbox, if one waits, and the one for a new sandbox. */
function requestsFor(
  request: StartJobRequest,
  { conversation, snapshot, context }: ThreadRun,
  previous: ThreadSandbox | undefined,
  now: number,
) {
  const told = context ? `${context}\n\n${request.prompt}` : request.prompt
  // Without a snapshot recordRunEnd stops the sandbox. Its provider must capture on completion.
  if (!snapshot) return { fresh: { ...request, prompt: told } }
  const keep = { key: conversation, minutes: autoStopMinutesOf(snapshot) }
  const fresh: StartJobRequest = { ...request, prompt: told, keep }
  if (!previous || previous.agent !== snapshot.agent) return { fresh }
  const plan = planResume(previous, now)
  if (plan === 'new-sandbox') return { fresh }
  const { sandboxId, cursor, commit } = previous
  const resume = { sandboxId, ...(cursor !== undefined && { cursor }), ...(commit && { commit }) }
  // pi restarts without memory; a session has its own.
  const prompt = plan === 'same-session' ? request.prompt : told
  return { fresh, continued: { ...request, prompt, keep: { ...keep, resume } } }
}

function newRecord(
  { jobId, restored }: SandboxJob,
  { conversation, snapshot }: ThreadRun,
  startedAt: number,
): Omit<ThreadSandbox, 'results'> {
  return {
    ...{ conversation, sandboxId: jobId, state: 'active', startedAt },
    ...(snapshot && { agent: snapshot.agent, snapshot }),
    ...(restored?.state === 'new-sandbox' && { commit: restored.commit }),
  }
}

function startedRecord(
  job: SandboxJob,
  run: ThreadRun,
  previous: ThreadSandbox | undefined,
  now: number,
): ThreadSandbox {
  // A thread's first sandbox restores nothing.
  if (!previous || !job.restored) return { ...newRecord(job, run, now), results: [] }
  const notice = presentRestore(job.restored)
  const isNew = job.restored.state === 'new-sandbox'
  return {
    ...(isNew ? { ...newRecord(job, run, now), results: previous.results } : previous),
    ...{ state: 'active' },
    ...(notice && { notice }),
  }
}

function restoreFor({ patch }: StartJobRequest, previous: ThreadSandbox | undefined, now: number) {
  if (previous?.capturePendingUntil !== undefined) throw new Error('Sandbox stop unconfirmed')
  // A newer sandbox may have opened while the restore was in the runner queue.
  if (patch && previous && sandboxState(previous, now) !== 'stopped')
    throw new Error('Sandbox busy')
  // At zero minutes the restore command itself ended the container. A successful
  // work request replaces the record, consuming the pending reference once.
  return patch ?? (previous?.state === 'stopped' ? previous.pendingPatch : undefined)
}

async function startFresh(
  store: ThreadSandboxRepository,
  previous: ThreadSandbox | undefined,
  request: StartJobRequest,
  provider: Start,
) {
  try {
    return await provider(request)
  } catch (error) {
    // A transient failure can be retried. An expired restore would block every later request.
    if (
      previous?.pendingPatch &&
      previous.pendingPatch.name === request.patch?.name &&
      error instanceof Error &&
      error.message === 'Patch expired'
    ) {
      const stopped = { ...previous }
      delete stopped.pendingPatch
      await store.put(stopped)
    }
    throw error
  }
}

/**
 * One run of a thread, in the sandbox that waits for it or else in a new one. Its record says
 * `active` from the start until `end`, so a run that never ends leaves nothing to continue. A record
 * that cannot be written never abandons the run.
 */
export function threadSandboxRun(sandboxes: ThreadSandboxes, run: ThreadRun) {
  const { store, now = Date.now } = sandboxes
  const { conversation, logger } = run
  let record: ThreadSandbox | undefined
  const quietly = (write: Promise<void>) =>
    write.catch((err: unknown) =>
      logger.error({ event: 'sandbox.record.failed', err }, 'thread sandbox not recorded'),
    )
  const start = async (
    previous: ThreadSandbox | undefined,
    request: StartJobRequest,
    provider: Start,
  ) => {
    const { fresh, continued } = requestsFor(request, run, previous, now())
    if (!continued) return startFresh(store, previous, fresh, provider)
    try {
      return await provider(continued)
    } catch (error) {
      if (error instanceof SessionUnavailableError) return provider(fresh)
      // The session may hold the request: its cursor no longer says where the next run begins.
      if (error instanceof PromptDeliveryUnknownError) await endSandbox(store, conversation)
      throw error
    }
  }
  const open: OpenSandbox = async (request, provider) => {
    const previous = await store.get(conversation)
    const patch = restoreFor(request, previous, now())
    const job = await start(previous, patch ? { ...request, patch } : request, provider)
    record = startedRecord(job, run, previous, now())
    if (patch && job.restored?.state === 'new-sandbox') {
      const notice = presentRestore(job.restored, patch.name)
      if (notice) record = { ...record, notice }
    }
    // Persist the explicit restore with the active run so its completing worker can
    // carry it once. A work request that consumes the reference never writes it back.
    if (request.patch && autoStopMinutesOf(run.snapshot) === 0)
      record = { ...record, pendingPatch: request.patch }
    await quietly(store.put(record))
    return job
  }
  return {
    open,
    /** What the thread is told of the sandbox, once open. */
    notice: () => record?.notice,
    async end(result?: SandboxResult) {
      if (!record || result?.yielded) return
      await quietly(recordRunEnd(sandboxes, conversation, record.sandboxId, result))
    },
  }
}
