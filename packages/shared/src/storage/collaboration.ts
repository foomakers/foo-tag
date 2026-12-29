import type { AppConfig } from '../config.js'
import type { AgentId } from '../environment.js'
import type { Effort } from '../provider-settings.js'
import type { Readable } from '../read.js'

/** The fields of a delivered mention that become a registered input. */
export interface InputCandidate {
  teamId: string
  channelId: string
  eventId: string
  threadTs: string
  text: string
  /** user id of the author (authorization is #21). */
  authorId?: string
  /** event ts: send order within the conversation. */
  eventTs?: string
  /** message ts: the target of an edit or deletion. */
  messageTs?: string
  /** Whether the adapter identified a direct address. Older inputs omit this. */
  addressed?: boolean
  /** The attachment notice is still due, even if another event resumes delivery. */
  attachmentNoticePending?: boolean
  /** Retained as completed conversation context outside the job input queue. */
  passive?: boolean
}

/** Identifies one registered input. */
export type InputKey = Pick<InputCandidate, 'teamId' | 'channelId' | 'eventId'>

/** Identifies one conversation (team, channel, root ts). */
export type ThreadKey = Pick<InputCandidate, 'teamId' | 'channelId' | 'threadTs'>

/** Only a newly registered input may be queued. */
export type RegisterResult = { isNew: true; inputId: number } | { isNew: false }

/** Identifies one conversation (thread) and bounds how many inputs a read returns. */
export interface ConversationQuery {
  teamId: string
  channelId: string
  threadTs: string
  /** Max inputs returned (the most recent ones). */
  limit: number
  /** When set, only inputs registered before this event (same team/channel) are returned; later-registered ones are excluded whatever their ts. */
  beforeEventId?: string
  /** Exclude withdrawn text from prompts. Audit reads retain it by default. */
  excludeRevoked?: boolean
  /** Only include inputs already dispatched, including completed legacy rows. */
  deliveredOnly?: boolean
}

export interface DeliveredHistoryQuery extends ThreadKey {
  /** Exclude the current input and anything sent or registered after it. */
  before: { eventTs: string; eventId: string; inputId: number }
  pageSize: number
}

/** Identifies a registered input by its message ts (what edit/delete events carry). */
export interface MessageKey {
  teamId: string
  channelId: string
  messageTs: string
  /** Some deletions omit the root. */
  threadTs?: string
  userId?: string
  editedTs?: string
  /** Bot identity for classifying a queued edit at dispatch. */
  botUserId?: string
}

/** `acted-on`: a run already took the input (immutable). `unknown`: not a (live) registered input. */
export type EditOutcome = 'replaced' | 'acted-on' | 'unknown'
export type RemoveOutcome = 'removed' | 'revoked' | 'unknown'

/** Registers mention inputs, collapsing delivery retries via the idempotency key. */
export interface InputStore {
  /** Idempotently remember the send time of an authorized mention. */
  recordMention(thread: ThreadKey, mentionedAtMs: number): Promise<void>
  /** True if a mention at or before atMs started a window covering atMs. */
  isFollowing(thread: ThreadKey, atMs: number, durationMs: number): Promise<boolean>
  /** Conditional write: replace text on a newer edit of a pending, leased or live passive input. */
  edit(key: MessageKey, text: string): Promise<EditOutcome>
  /** Conditional write: pending or leased → delete; consumed or completed → revoke and keep for audit. */
  remove(key: MessageKey): Promise<RemoveOutcome>
  /** Idempotent claim on (team, channel, event). Passive inputs start completed. */
  register(input: InputCandidate): Promise<RegisterResult>
  /** Atomically exclude a pending or leased input from routing and save its repository denial. */
  rejectWithRepositoryNotice(input: InputKey, text: string): Promise<boolean>
  /** Returns the notice to its claimant, false for another claim, or undefined if never denied. */
  claimRepositoryNotice(input: InputKey, claimId: string): Promise<string | false | undefined>
  /** Reopens only this sender's claim when the reply is known to be unsent. */
  releaseRepositoryNotice(input: InputKey, claimId: string): Promise<void>
  /** Records that the claimant's reply was delivered; only the claim's owner confirms. The notice stays claimed. */
  confirmRepositoryNotice(input: InputKey, claimId: string): Promise<void>
  /** Conditional write: settles the thread's claimed, unconfirmed notices for good, without resending. */
  closeUncertainRepositoryNotices(
    thread: ThreadKey,
    by: { operatorId: string; declaration: string },
  ): Promise<ClosedRepositoryNotice[]>
  /** Idempotent claim: the notice is taken once across immediate and queued delivery. */
  takeAttachmentNotice(input: InputKey): Promise<boolean>
  restoreAttachmentNotice(input: InputKey): Promise<void>
  findByMessageTs(key: MessageKey): Promise<InputCandidate | undefined>
  /** A conversation's registered inputs in send order (event ts, then event_id), bounded to the most recent `limit`. */
  readConversation(query: ConversationQuery): Promise<InputCandidate[]>
  /** Unrevoked, delivered predecessors from newest to oldest, loaded on demand. */
  readDeliveredHistory(query: DeliveredHistoryQuery): AsyncIterable<InputCandidate>
  /** Unprocessed inputs registered for one thread (read-only). */
  pendingCount(channelId: string, threadTs: string): Promise<number>
  /** Mark an input processed once its reply was posted. */
  markProcessed(input: InputKey): Promise<void>
  /** Idempotent claim pending → leased; false when another run already leased it (or it is past pending). */
  lease(input: InputKey): Promise<boolean>
  /** Idempotent claim leased → consumed. */
  consume(input: InputKey): Promise<boolean>
  /**
   * All-or-nothing write: claim leased → consumed (idempotent claim, one winner) and drop its
   * queue link; returns the latest text, or undefined if withdrawn, already claimed or rejected.
   * `accept` is synchronous and judges the latest text inside the write; rejecting writes nothing.
   */
  consumeText(input: InputKey, accept?: (text: string) => boolean): Promise<string | undefined>
  /** Conditional write consumed → completed. */
  complete(input: InputKey): Promise<boolean>
  /**
   * All-or-nothing write: lease a batch of pending inputs, oldest first by event ts and event ID.
   * One caller wins the batch and other contenders return `[]`. DynamoDB caps each call at
   * `ATOMIC_WRITE_LIMIT` inputs and leaves any overflow pending.
   */
  leaseConversation(conv: ThreadKey): Promise<InputCandidate[]>
  /** Recovery: inputs leased but never consumed become pending again; returns how many. */
  recoverLeased(): Promise<number>
  /** Whether this author already addressed the bot in this thread. */
  hasAddressed(key: ThreadKey & { authorId: string }): Promise<boolean>
  /** Registered inputs (all states). */
  count(): Promise<number>
}

export type PrepareInput = (text: string, botUserId?: string) => string | undefined

export type MessageOrigin = Partial<{
  channelId: string
  messageTs: string
  teamId: string
  threadTs: string
  userId: string
}>

export type Origin =
  | { inputId: number }
  | (MessageOrigin & { channelId: string; messageTs: string })

/**
 * Per-job FIFO of thread inputs posted while a run was active. Collaboration
 * owns the queue; Session reads and clears it only through this contract.
 */
export interface PendingInputs {
  /**
   * All-or-nothing write: queue the input; true when no input was listed as pending before it.
   * Registered inputs reference their live row. Standalone inputs keep their text here.
   */
  append(jobId: string, text: string, origin?: Origin, botUserId?: string): Promise<boolean>
  /** Idempotent claim: lease the oldest registered input (FIFO by `seq`), retaining its queue position until consumption. */
  takeNext(conversation: ThreadKey): Promise<InputCandidate | undefined>
  /** Conditional write: return an undispatched lease to its original position for the next run. */
  release(input: InputKey): Promise<boolean>
  /** Conditional write: replace a still-queued input's text in place when the edit is newer (FIFO position kept). */
  edit(
    channelId: string,
    messageTs: string,
    text: string,
    change?: MessageKey,
  ): Promise<'replaced' | 'unknown'>
  /** Drop a still-queued input. */
  remove(channelId: string, messageTs: string, change?: MessageKey): Promise<'removed' | 'unknown'>
  /** The job's pending inputs, FIFO by `seq` (read-only). */
  listPending(jobId: string): Promise<string[]>
  /** Count thread and legacy session rows without moving or consuming them. */
  countPending(
    jobId: string,
    previousId?: string,
    legacyThread?: LegacyThreadQueue,
  ): Promise<number>
  clearPending(jobId: string): Promise<void>
  /**
   * All-or-nothing write (idempotent claim per input): prepare the latest text at dispatch, FIFO by
   * `seq`, claim each registered input once and drop the queue links. Omit undefined results
   * without marking them consumed. `prepare` is synchronous and runs inside the write.
   */
  takePending(jobId: string, prepare?: PrepareInput): Promise<string[]>
  /**
   * Snapshot for remote delivery. Call `begin` before the provider call, then `release` on a
   * confirmed rejection or `accept` + `acknowledge` once it answers. A row whose attempt never
   * resolved is `inDoubt`: it may have been delivered, so it is never sent again.
   */
  forDelivery(
    jobId: string,
    previousId?: string,
    legacyThread?: LegacyThreadQueue,
  ): Promise<DeliveryRow[]>
}

/** Match older channel-keyed rows using their recorded conversation. */
export interface LegacyThreadQueue extends ThreadKey {
  jobId: string
}

export interface DeliveryRow {
  id: number
  text: string
  /** An earlier attempt never resolved. Read fresh: a release or acceptance changes it. */
  inDoubt(): Promise<boolean>
  begin(): Promise<void>
  release(): Promise<void>
  accept(): Promise<void>
  /** All-or-nothing write: drop the row and its delivery state. */
  acknowledge(): Promise<void>
}

export type ChannelSeed = Pick<AppConfig['channels'][number], 'channelId' | 'allowlist' | 'admins'>

export type AllowlistGrant = 'allowlist' | 'admin'

export interface AllowlistEntry {
  slackUserId: string
  isAdmin: boolean
}

export interface GrantChange {
  channelId: string
  operatorId: string
  targetId: string
  action: 'add' | 'remove'
  grant: AllowlistGrant
}

/** `actorId` is a Google account id, `targetId` a chat user id. */
export interface OrgGrantChange {
  actorId: string
  channelId: string
  targetId: string
  action: 'add' | 'remove'
  grant: AllowlistGrant
}

export interface AllowlistStore {
  list(channelId: string): Promise<AllowlistEntry[]>
  add(channelId: string, slackUserId: string, grant: AllowlistGrant): Promise<void>
  /** All-or-nothing write: drop the grant, deleting the row when no other grant remains. */
  remove(channelId: string, slackUserId: string, grant: AllowlistGrant): Promise<void>
  /** Either an explicit grant or admin status permits use. */
  isAllowed(channelId: string, slackUserId: string): Promise<boolean>
  isAdmin(channelId: string, slackUserId: string): Promise<boolean>
  /** Operator-level check for commands not scoped to a channel (e.g. `agent op`). */
  isAdminAnywhere(slackUserId: string): Promise<boolean>
  /**
   * Idempotent claim + all-or-nothing write: seed a channel from config once (the seed marker
   * survives an admin revoking every grant); later or concurrent seeds write nothing.
   */
  seedFromConfig(seed: ChannelSeed): Promise<void>
  /**
   * Conditional write: apply the change only if the operator is a channel admin at write
   * time, else nothing is written and `admin-required` is returned.
   */
  manageGrant(change: GrantChange): Promise<'applied' | 'admin-required'>
  /**
   * Conditional write: give or remove a grant in any channel, only if the actor is org admin at
   * write time, else nothing is written.
   */
  changeGrantAsOrgAdmin(change: OrgGrantChange): Promise<'applied' | 'org-admin-required'>
}

export interface RaiseQuestion {
  teamId: string
  channelId: string
  threadTs: string
  jobId: string
  action: string
  prompt: string
  options: string[]
  /** user id of the triggering user; absent for a system-raised question. */
  requesterId?: string
  /** Epoch ms. */
  expiresAt: number
}

export interface Question {
  id: number
  teamId: string
  channelId: string
  threadTs: string
  jobId: string
  action: string
  prompt: string
  options: string[]
  allowedAnswerers: string[]
  expiresAt: number
  status: 'open' | 'closed'
  chosenOption?: string
  messageTs?: string
}

export interface Click {
  actorId: string
  option: string
  /** Idempotency key of one interaction. */
  actionKey: string
}

export type AnswerOutcome =
  | { kind: 'unknown' }
  | { kind: 'refused' }
  | { kind: 'expired' }
  | { kind: 'duplicate' }
  | { kind: 'closed'; question: Question }
  | { kind: 'contribution'; question: Question }

/** Requester ∪ channel admins, by user id only. */
export function isAllowedAnswerer(
  question: Pick<Question, 'allowedAnswerers'>,
  actorId: string,
  admins: readonly string[],
): boolean {
  return actorId !== '' && (question.allowedAnswerers.includes(actorId) || admins.includes(actorId))
}

/** Persistent questions: every resolution reads the store, never in-memory state. */
export interface QuestionStore {
  raise(input: RaiseQuestion): Promise<Question>
  /**
   * Conditional write: raise unless the thread already has an answerable question for the action;
   * of N concurrent calls exactly one creates it, the rest get that question.
   */
  raiseIfNoneOpen(input: RaiseQuestion): Promise<{ question: Question; created: boolean }>
  find(id: number): Promise<Question | undefined>
  /** The thread's still-answerable question for an action, if any. */
  findOpen(
    teamId: string,
    channelId: string,
    threadTs: string,
    action: string,
  ): Promise<Question | undefined>
  /** Withdraw a question nobody can answer (its message never posted). */
  close(id: number): Promise<void>
  setMessageTs(id: number, messageTs: string): Promise<void>
  /**
   * Conditional write: authorize, then close (only while open and unexpired; of N concurrent
   * clicks exactly one closes) or record a contribution. Refused and expired clicks leave no
   * trace; a retried click (same `actionKey`) is a no-op.
   */
  answer(id: number, click: Click, admins: readonly string[]): Promise<AnswerOutcome>
}

/**
 * The post-once ledger: a run's final result is accepted once (collaboration
 * reliability). A re-delivery of the same run finds it already recorded and does
 * not post a second message.
 */
export interface PublishLedger {
  /** True when the run's result was already published. */
  has(runId: string): Promise<boolean>
  /** Idempotent claim: record the run as published; a repeat records nothing. */
  record(runId: string, refinement?: ThreadKey): Promise<void>
  /** Retry only a pending measurement. Never re-publish or add later participants. */
  retryMeasurement?(runId: string): Promise<void>
}

/** A refusal claimed but never confirmed delivered: possibly sent, never resent. No text or author. */
export interface UncertainRepositoryNotice {
  teamId: string
  channelId: string
  threadTs: string
  eventId: string
  /** ISO time of the claim. */
  claimedAt: string
}

/** An uncertain refusal settled by an operator's declaration. */
export interface ClosedRepositoryNotice extends InputKey, ThreadKey {
  closedBy: string
  /** ISO time of the closing. */
  closedAt: string
  declaration: string
}

/** A registered input as the dashboard reads it: who, where and how far. Never the text. */
export type InputTrace = ThreadKey &
  InputKey & {
    authorId?: string
    eventTs?: string
    state: 'pending' | 'leased' | 'consumed' | 'completed'
    /** ISO UTC. */
    consumedAt?: string
  }

export interface CollaborationReads {
  /** Claimed, unconfirmed repository notices not closed by an operator, oldest first. */
  uncertainRepositoryNotices(): Promise<Readable<UncertainRepositoryNotice[]>>
  /** Queue depth: inputs registered but not yet processed. */
  queueDepth(): Promise<Readable<number>>
  /** Every input except passive and revoked ones, in no particular order. */
  inputTraces(): Promise<Readable<InputTrace[]>>
  /** Threads whose published refinement had more than one participant (0 when not measured). */
  collaborativeRefinements(): Promise<number>
}

/**
 * What one thread overrides; an absent field means the default.
 * Empty `connectors` = none of those enabled for the channel. Empty `repo` = no repository, not
 * even the channel default. `repoLocked`: a sandbox was created on `repo`, which stays.
 * `lockedAgent`: the agent of that sandbox; the fields of `lockedFields` stay too.
 */
export type ThreadSettings = {
  model?: string
  effort?: Effort
  connectors?: string[]
  repo?: string
  repoLocked?: true
  environmentId?: string
  lockedAgent?: AgentId
}

/** What a created sandbox runs with; its agent decides which fields it fixes (`lockedFields`). */
export interface SandboxLock {
  agent: AgentId
  environmentId: string
  model: string
  effort?: Effort | undefined
}

export interface ThreadSettingsStore {
  /** The thread's settings; `{}` when none. */
  getThreadSettings(thread: ThreadKey): Promise<ThreadSettings>
  /**
   * Atomic partial update: absent field untouched, `undefined` clears it. All cleared ⇒ no item.
   * Conditional write: a patch naming a locked field writes nothing and returns false.
   */
  setThreadSettings(
    thread: ThreadKey,
    patch: {
      model?: string | undefined
      effort?: Effort | undefined
      connectors?: string[] | undefined
      repo?: string | undefined
      environmentId?: string | undefined
    },
  ): Promise<boolean>
  /** Idempotent claim: the thread's sandbox is on `repo`; the first lock stays. */
  lockRepository(thread: ThreadKey, repo: string): Promise<void>
  /** Write-once: the first lock stays. Answers the settings then in force. */
  lockSandbox(thread: ThreadKey, lock: SandboxLock): Promise<ThreadSettings>
}

/** A company member who signed in to the console, keyed by Google `sub`. */
export interface ConsoleUser {
  id: string
  email: string
  name: string
}

/** A console session: only the SHA-256 of the cookie token is stored. `expiresAt` is epoch ms. */
export interface ConsoleSession {
  tokenHash: string
  userId: string
  expiresAt: number
}

/** Console users and their revocable sessions (ADR-015). */
export interface ConsoleIdentityStore {
  /** Idempotent claim on the user id: the first record wins, later ones write nothing. */
  recordUser(user: ConsoleUser): Promise<void>
  /** All-or-nothing write of one session. */
  createSession(session: ConsoleSession): Promise<void>
  /** The session's user while `now` is before its expiry; undefined when unknown, expired or the user is unrecorded (read-only). */
  findSessionUser(tokenHash: string, now: number): Promise<ConsoleUser | undefined>
  /** Idempotent claim: deletes this session only; deleting an absent one is a no-op. */
  deleteSession(tokenHash: string): Promise<void>
}

/** A chat user in one workspace, as delivered by the platform. */
export interface ChatUser {
  teamId: string
  userId: string
}

/** A Google account: `sub` and email. */
export interface GoogleAccount {
  id: string
  email: string
}

/** A chat user's link state. `generation` starts at 0 and grows at every unlink. */
export interface ChatIdentity {
  generation: number
  account?: GoogleAccount
}

/** One link attempt: the token's claims plus the account that signed in. `expiresAt` is epoch ms. */
export interface LinkAttempt {
  tokenId: string
  user: ChatUser
  generation: number
  account: GoogleAccount
  expiresAt: number
}

export type LinkOutcome = 'linked' | 'chat-user-linked' | 'account-linked' | 'stale'

/** One link, seen from the Google account. */
export interface IdentityLink {
  accountId: string
  user: ChatUser
}

/** Chat user ↔ Google account links, one-to-one per workspace, and single-use link redemptions. */
export interface IdentityLinkStore {
  /** The chat user's generation and linked account (read-only). */
  findByChatUser(user: ChatUser): Promise<ChatIdentity>
  /** The chat user linked to the account in that workspace (read-only). */
  findByAccount(teamId: string, accountId: string): Promise<ChatUser | undefined>
  /** Every current link, ordered by workspace and account (read-only). */
  listLinks(): Promise<IdentityLink[]>
  /** Idempotent claim on the token id: true once, also after the redemption was taken; false when expired at `now`. */
  redeemToken(attempt: LinkAttempt, now: number): Promise<boolean>
  /** Idempotent claim: hands the redemption to one caller, before its expiry only; keeps no account behind. */
  takeRedeemed(tokenId: string, now: number): Promise<LinkAttempt | undefined>
  /** One conditional write: of N concurrent calls one wins. `stale` when the generation changed. */
  link(attempt: Pick<LinkAttempt, 'user' | 'generation' | 'account'>): Promise<LinkOutcome>
  /** Removes both sides and moves to the next generation, voiding what started before. `stale` when the generation changed or nothing is linked. */
  unlink(user: ChatUser, generation: number): Promise<'unlinked' | 'stale'>
}

/** `actorId` and `targetId` are Google account ids. */
export interface OrgAdminChange {
  actorId: string
  targetId: string
  action: 'add' | 'remove'
}

/** Console accounts and who among them is org admin. One org admin always remains once there is one. */
export interface OrgRoleStore {
  /** Accounts recorded at sign-in, ordered by id (read-only). */
  listAccounts(): Promise<ConsoleUser[]>
  isOrgAdmin(accountId: string): Promise<boolean>
  /** Account ids, ordered (read-only). */
  listOrgAdmins(): Promise<string[]>
  /**
   * Conditional write: applied only if the actor is org admin at write time and one org admin
   * remains, else nothing is written.
   */
  changeOrgAdmin(
    change: OrgAdminChange,
  ): Promise<'applied' | 'org-admin-required' | 'last-org-admin'>
  /** Idempotent claim: the first nonempty list of lower-case emails is kept; later ones write nothing. */
  seedOrgAdmins(emails: readonly string[]): Promise<void>
  /** Idempotent claim: an account signing in with a seeded email becomes org admin; each email counts once. */
  claimSeed(account: GoogleAccount): Promise<void>
}

/** Collaboration ports: inputs, pending-input FIFO, allowlist, questions, publish ledger, console identity, org roles, reads. */
export interface CollaborationStore {
  readonly inputs: InputStore
  readonly pendingInputs: PendingInputs
  readonly allowlist: AllowlistStore
  readonly questions: QuestionStore
  readonly publishLedger: PublishLedger
  readonly consoleIdentity: ConsoleIdentityStore
  readonly identityLinks: IdentityLinkStore
  readonly orgRoles: OrgRoleStore
  readonly reads: CollaborationReads
  readonly threadSettings: ThreadSettingsStore
}
