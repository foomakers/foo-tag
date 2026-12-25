import { autoStopMinutesOf, type ThreadSandbox, type ThreadSandboxRepository } from '@learnn/shared'

/** Anthropic keeps a session's files for 30 days from its start, whatever its activity. */
const SESSION_FILES_MS = 30 * 24 * 60 * 60_000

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
    if (agent !== 'pi' || state === 'stopped') continue
    await remove(sandboxId).catch(() => undefined)
    await endSandbox(store, conversation)
  }
}
