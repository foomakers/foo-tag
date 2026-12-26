import {
  channelRepositories,
  findBinding,
  parseSkillCommand,
  presentRepositoryAmbiguous,
  presentRepositoryChoice,
  presentRepositoryDefault,
  presentRepositoryLocked,
  presentRepositoryNotAllowed,
  presentRepositorySetup,
  repositoryQuestion,
  resolveRepository,
  type ChannelRepositories,
  type RepositoryResolution,
} from '@learnn/collaboration'
import { findPatch, type StartJobRequest } from '@learnn/execution'
import type {
  AppConfig,
  ChannelMessage,
  PatchRepository,
  RaiseQuestion,
  ThreadKey,
  ThreadSettingsStore,
  TrackerId,
} from '@learnn/shared'

/** The tracker a repository's backlog is read from; `teamKey` for Linear only. */
export interface BacklogTracker {
  id: TrackerId
  teamKey?: string | undefined
}

export interface BacklogThread extends ThreadKey {
  repo: string
  jobId: string
  userId: string
}

export interface RepositoryDeps {
  /** Read on every request, so a saved list applies without a restart. */
  ofChannel(channelId: string): Promise<ChannelRepositories>
  threads: ThreadSettingsStore
  /** Posts the confirmation question of a proposed repository. */
  ask(question: Omit<RaiseQuestion, 'expiresAt'>): Promise<void>
  /** Undefined while the thread is asked which tracker it is: `resume` runs on its answer. */
  trackerOf?(
    thread: BacklogThread,
    resume: (tracker: BacklogTracker) => Promise<void>,
  ): Promise<BacklogTracker | undefined>
}

interface Deps {
  config: AppConfig
  /** Absent: each binding's own repository, and nothing kept per thread. */
  repositories?: Pick<RepositoryDeps, 'ofChannel' | 'threads'>
}

interface Selection {
  refusal?: string | undefined
  selected?: string
  changed?: boolean
  question?: ReturnType<typeof repositoryQuestion>
}

export async function repositoriesOf({ config, repositories }: Deps, channelId: string) {
  return repositories
    ? repositories.ofChannel(channelId)
    : channelRepositories(findBinding(config, channelId), undefined)
}

export const hasRepository = async (deps: Deps, channelId: string): Promise<boolean> =>
  (await repositoriesOf(deps, channelId)).allowed.length > 0

/** Whether the thread may have a sandbox: one already created outlives the channel's list. */
export async function mayHaveSandbox(deps: Deps, thread: ThreadKey): Promise<boolean> {
  if (await hasRepository(deps, thread.channelId)) return true
  return !!(await deps.repositories?.threads.getThreadSettings(thread))?.repoLocked
}

async function resolveThread(deps: Deps, thread: ThreadKey, text: string) {
  const [channel, saved = {}] = await Promise.all([
    repositoriesOf(deps, thread.channelId),
    deps.repositories?.threads.getThreadSettings(thread),
  ])
  return { allowed: channel.allowed, saved, found: resolveRepository(channel, saved, text) }
}

/** Only a message to the bot names a repository; of a command, only its input does. */
function namingText({ text, addressed }: ChannelMessage): string {
  if (addressed === false) return ''
  const command = parseSkillCommand(text)
  if (!command) return text
  return command.kind === 'run' ? command.input : ''
}

/** An unclear name is not asked about again once the thread's repository was confirmed. */
function settled(
  found: RepositoryResolution,
  { repositoryConfirmed }: ChannelMessage,
  repo: string | undefined,
): RepositoryResolution {
  if (!repositoryConfirmed || found.kind !== 'unsure' || found.repo !== repo) return found
  return { kind: 'use', repo, source: 'thread' }
}

/**
 * Sets the repository a message names on its thread. A refusal says how to fix it and sets nothing;
 * `selected` is the repository named, `changed` whether the thread was not on it already;
 * `question` asks which one is meant before anything starts.
 */
export async function selectRepository(
  deps: Deps,
  event: ChannelMessage & { threadTs: string },
  access: (repo: string) => Promise<string | undefined>,
): Promise<Selection> {
  const { allowed, saved, found: named } = await resolveThread(deps, event, namingText(event))
  const found = settled(named, event, saved.repo)
  switch (found.kind) {
    case 'none':
      return {}
    case 'ambiguous':
      return { refusal: presentRepositoryAmbiguous(found.candidates) }
    case 'locked':
      return { refusal: presentRepositoryLocked(found.repo) }
    case 'not-allowed':
      // Removed from the channel after its sandbox was created: only new work is refused.
      return saved.repoLocked ? {} : { refusal: presentRepositoryNotAllowed(found.repo, allowed) }
    case 'unsure':
      return askUnsure(deps, event, found, allowed)
    case 'use': {
      const { repo, source } = found
      const refusal = await access(repo)
      return refusal || source !== 'named' ? { refusal } : select(deps, event, repo, saved.repo)
    }
  }
}

async function select(
  deps: Deps,
  thread: ThreadKey,
  repo: string,
  current: string | undefined,
): Promise<Selection> {
  const refused = await setRepository(deps, thread, repo, current)
  return refused ?? { selected: repo, changed: repo !== current }
}

/** Refused when nobody can be asked. */
function askUnsure(
  { repositories }: Deps,
  { teamId, channelId, threadTs, userId, ts }: ChannelMessage & { threadTs: string },
  { name, repo }: { name: string; repo: string },
  allowed: readonly string[],
): Selection {
  if (!repositories || !userId) return { refusal: presentRepositoryNotAllowed(name, allowed) }
  return { question: repositoryQuestion({ teamId, channelId, threadTs, userId, ts }, repo, name) }
}

/** A refusal when the sandbox was created meanwhile. */
async function setRepository(
  { repositories }: Deps,
  thread: ThreadKey,
  repo: string,
  current: string | undefined,
): Promise<{ refusal: string } | undefined> {
  if (!repositories || repo === current) return undefined
  if (await repositories.threads.setThreadSettings(thread, { repo })) return undefined
  const { repo: locked = '' } = await repositories.threads.getThreadSettings(thread)
  return locked === repo ? undefined : { refusal: presentRepositoryLocked(locked) }
}

export type WorkRepository =
  /** `notice` announces a default nobody chose in the thread. */
  | { kind: 'ready'; repo: string; notice?: string; patch?: StartJobRequest['patch'] }
  /** Nobody named one and there is no default. */
  | { kind: 'choose'; allowed: readonly string[]; text: string }
  | { kind: 'refused'; text: string }

/** Use the patch repository instead of the channel default. Only startup may lock the choice. */
export async function restoreRepository(
  deps: Deps & { patches?: PatchRepository },
  thread: ThreadKey,
  name: string,
  access: (repo: string) => Promise<string | undefined> | undefined,
): Promise<WorkRepository> {
  const refused = (text: string) => ({ kind: 'refused', text }) as const
  const { channelId } = thread
  const patch = await findPatch(deps.patches, thread, name)
  if (!patch) return refused('Patch not found in this channel.')
  if (patch.expiresAt <= Date.now()) return refused('This patch has expired.')
  const { repo, baseCommit } = patch
  const { allowed } = await repositoriesOf(deps, channelId)
  if (!allowed.includes(repo)) return refused(presentRepositoryNotAllowed(repo, allowed))
  const saved = await deps.repositories?.threads.getThreadSettings(thread)
  if (saved?.repo && saved.repo !== repo)
    return refused('This thread uses another repository. Restore the patch in a new thread.')
  const notice = await access(repo)
  if (notice) return refused(notice)
  return { kind: 'ready', repo, patch: { name, baseCommit } }
}

/** The repository the thread's work goes to, or what the thread is told instead. */
export async function workRepository(deps: Deps, thread: ThreadKey): Promise<WorkRepository> {
  const { allowed, found } = await resolveThread(deps, thread, '')
  if (found.kind === 'use') {
    const { repo, source } = found
    const announced = source === 'default' && deps.repositories
    return { kind: 'ready', repo, ...(announced && { notice: presentRepositoryDefault(repo) }) }
  }
  if (found.kind === 'not-allowed')
    return { kind: 'refused', text: presentRepositoryNotAllowed(found.repo, allowed) }
  return allowed.length
    ? { kind: 'choose', allowed, text: presentRepositoryChoice(allowed) }
    : { kind: 'refused', text: presentRepositorySetup() }
}
