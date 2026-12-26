import { link, mention, untrusted, type AgentId } from '@learnn/shared'
import type { Resolved } from './thread-settings.js'

/** In-thread presentation of a generated answer. */
export function presentAnswer(text: string): string {
  return text.trim()
}

/** Refusal for a model that is no longer allowed; ids only. A thread reset cannot clear a channel default. */
export function presentModelRefused(
  requested: string,
  allowed: readonly string[],
  origin: SettingView['origin'],
): string {
  if (!requested) return 'No AI provider is configured. Ask an org admin to add one in the console.'
  const list = `Allowed: ${allowed.join(', ')}. Use \`model <id>\` to pick one`
  return origin === 'channel'
    ? `The channel default model \`${requested}\` is not available. ${list} for this thread, or ask a channel admin to change it.`
    : `Model \`${requested}\` is not available. ${list} or \`model default\` to reset.`
}

export function presentUnauthorized(): string {
  return 'Non hai accesso al bot in questo canale.'
}

/** In-thread presentation of an error, surfaced to the user without leaking internals. */
export function presentError(botName: string): string {
  return `${botName} couldn't generate a reply right now. Please try again.`
}

/**
 * In-thread presentation of a triage deferral: the request needs a sandbox the
 * bot cannot start yet. Names what is deferred and is explicit that nothing was
 * created (sandbox creation lands in a later story).
 */
export function presentSandboxNeeded(deferred: string): string {
  return `I can only answer read-only questions here right now. This needs a sandbox I can't start yet: ${deferred}. I haven't created one — that's coming in a later update.`
}

/** In-thread presentation of a mixed request: the read-only answer plus the deferred part. */
export function presentMixed(answer: string, deferred: string): string {
  return `${presentAnswer(answer)}\n\nThe rest needs a sandbox I can't start yet: ${deferred}. I haven't created one.`
}

export function presentRepositorySetup(): string {
  return 'Ask an operator to configure a repository for this channel using `repo` in `FOO_TAG_CHANNELS`, then ask again.'
}

export function presentBacklogRepositoryQuestion(): string {
  return `Which repository should I use for the backlog? ${presentRepositorySetup()}`
}

const codeList = (values: readonly string[]) => values.map(v => `\`${v}\``).join(', ')

/** The thread's repository was named or confirmed. */
export function presentRepositorySelected(repo: string): string {
  return `This thread uses \`${repo}\`.`
}

/** Code work starts on the channel default: nobody chose it in this thread. */
export function presentRepositoryDefault(repo: string): string {
  return `Using \`${repo}\`, the default repository of this channel.`
}

export function presentRepositoryPrompt(repo: string): string {
  return `Use \`${repo}\` for this thread?`
}

/** `name` may be a branch or a module, not a repository. */
export function presentRepositoryUnsure(name: string, repo: string): string {
  return `\`${name}\` is not an allowed repository of this channel. ${presentRepositoryPrompt(repo)} Your request starts once you confirm.`
}

export function presentRepositoryDeclined(): string {
  return 'Nothing was set. Name the repository to use, as `owner/name`.'
}

/** Nothing named, no default, nothing deduced. */
export function presentRepositoryChoice(allowed: readonly string[]): string {
  return `Which repository should this thread use? Allowed: ${codeList(allowed)}. Name one with your request.`
}

export function presentRepositoryAmbiguous(candidates: readonly string[]): string {
  return `More than one repository matches: ${codeList(candidates)}. Nothing was started. Name one as \`owner/name\`.`
}

export function presentRepositoryNotAllowed(repo: string, allowed: readonly string[]): string {
  const others = allowed.length ? ` Allowed: ${codeList(allowed)}.` : ''
  return `\`${repo}\` is not an allowed repository of this channel, so nothing was started.${others} A channel admin can add it on the Channels page of the console.`
}

export function presentRepositoryLocked(repo: string): string {
  return `This thread already has a sandbox on \`${repo}\`. Start a new thread to use another repository.`
}

/** A change of what the thread's sandbox fixed: nothing is saved. */
export function presentSandboxLocked({
  environment,
  model,
  effort,
}: {
  environment?: string
  model?: string | undefined
  effort?: string | null | undefined
}): string {
  const shown = (value: string) => `\`${untrusted(value)}\``
  const fixed = [
    ...(environment === undefined ? [] : [`environment ${shown(environment)}`]),
    ...(model === undefined
      ? []
      : [`model ${shown(model)}`, `effort ${effort ? shown(effort) : 'provider default'}`]),
  ]
  return `Nothing was changed. This thread already has a sandbox with ${fixed.join(', ')}. Start a new thread to use others.`
}

/** The environment, or a value of it, cannot start a sandbox now. */
export function presentStartRefused({
  environment,
  field,
  value,
  allowed,
}: {
  environment: string
  field: 'environment' | 'agent' | 'provider' | 'model'
  value: string
  allowed: readonly string[]
}): string {
  const what =
    field === 'environment'
      ? `Environment \`${untrusted(value)}\` no longer exists.`
      : `The ${field} \`${untrusted(value)}\` is not available in environment \`${untrusted(environment)}\`.`
  const valid = allowed.length ? codeList(allowed.map(untrusted)) : 'none'
  return `${what} Valid: ${valid}. Nothing was started. Change it with \`tune\`, or ask an org admin.`
}

/** The tracker answer is saved, but the operation that asked for it is gone. */
export function presentTrackerSaved(repo: string, tracker: string): string {
  return `\`${repo}\` uses ${tracker}. Send your request again.`
}

/** In-thread presentation asking for more detail on an empty or non-actionable mention. */
export function presentClarification(botName: string): string {
  return `${botName} needs a bit more detail — what would you like help with?`
}

/**
 * In-thread notice that opening the sandbox session failed (session open fails /
 * beta API error): the job does not silently hang — the failure is surfaced.
 */
export function presentSessionOpenFailed(detail: string): string {
  return `I couldn't start a sandbox session for this: ${detail}. Nothing is running — please try again.`
}

/** Where a run works when the thread had a sandbox before; nothing when it is still the same one. */
export function presentRestore(
  restored:
    | { readonly state: 'same-sandbox' | 'same-session' }
    | { readonly state: 'new-sandbox'; readonly commit: string },
  patchName?: string,
): string | undefined {
  if (restored.state !== 'new-sandbox')
    return restored.state === 'same-session'
      ? 'Session resumed, with its files and history.'
      : undefined
  const commit = restored.commit.slice(0, 7)
  if (patchName)
    return `Restored patch \`${untrusted(patchName)}\` in a new sandbox at commit \`${commit}\`.`
  return `New sandbox at commit \`${commit}\`. Earlier changes that were not saved are not in it.`
}

/** In-thread notice that a message arrived before the session was ready (queueing is #31). */
export function presentSessionNotReady(): string {
  return `The sandbox session isn't ready for messages yet — please resend in a moment.`
}

/** In-thread notice that the session stream dropped mid-run (resume is #28/#32). */
export function presentStreamInterrupted(): string {
  return `The sandbox session was interrupted before it finished. I haven't resumed it — that's coming in a later update.`
}

/** In-thread notice that thread attachments are ignored (handled separately in #23). */
export function presentAttachmentsIgnored(): string {
  return `I'm ignoring the attachment(s) in this thread for now — attachment handling is coming separately.`
}

/** In-thread presentation of an unavailable skill: the name is unknown/invalid, nothing ran (AC-3). */
export function presentSkillUnavailable(skill: string): string {
  return `Skill \`${untrusted(skill)}\` isn't available in this repository, so I didn't run anything. Send \`skills\` to see what I can run.`
}

/** A plugin skill whose name is taken, by the repository or by another plugin. */
export interface ExcludedSkillView {
  readonly skill: string
  readonly reason: 'repository' | 'plugins'
  readonly from: readonly { readonly repo: string; readonly plugin: string }[]
}

function presentExcluded({ skill, reason, from }: ExcludedSkillView): string {
  const plugins = from.map(f => `\`${untrusted(f.plugin)}\` (${untrusted(f.repo)})`).join(', ')
  const why =
    reason === 'repository'
      ? 'this repository has a skill with the same name'
      : 'these plugins have the same skill name'
  return `• \`${untrusted(skill)}\` of ${plugins}: ${why}.`
}

/** The plugin skills a sandbox starts without, and why: each agent gets them its own way. */
export function presentPluginSkillsLeftOut(
  skills: readonly { readonly name: string; readonly repo: string; readonly plugin: string }[],
  agent: AgentId,
): string {
  const why =
    agent === 'pi'
      ? 'their pinned version could not be read'
      : 'Managed Agents refused them or has not received them yet'
  const line = (s: (typeof skills)[number]) =>
    `• \`${untrusted(s.name)}\` of \`${untrusted(s.plugin)}\` (${untrusted(s.repo)})`
  return `Plugin skills this sandbox does not have, because ${why}:\n${skills.map(line).join('\n')}`
}

/** In-thread presentation of the runnable skill list, or a none-available notice. */
export function presentSkillList(
  skills: readonly { readonly name: string; readonly connectors: readonly string[] }[],
  excluded: readonly ExcludedSkillView[] = [],
): string {
  const leftOut = excluded.length
    ? `\nPlugin skills left out:\n${excluded.map(presentExcluded).join('\n')}`
    : ''
  if (skills.length === 0) return `No runnable skills are available in this repository.${leftOut}`
  const line = (s: (typeof skills)[number]): string =>
    `• \`${untrusted(s.name)}\`${s.connectors.length > 0 ? ` — connectors: ${s.connectors.map(untrusted).join(', ')}` : ''}`
  return `Runnable skills:\n${skills.map(line).join('\n')}${leftOut}`
}

/** An external write whose outcome is unknown, awaiting reconcile or operator action. */
export interface UncertainOperationView {
  readonly id: number
  readonly type: string
  readonly keyed: boolean
  readonly connectorUnavailable?: boolean
  /** The tool has no lookup: `agent op link` is always refused. */
  readonly unverifiable?: boolean
}

function resolutionOf({
  id,
  keyed,
  unverifiable,
  connectorUnavailable,
}: UncertainOperationView): string {
  if (connectorUnavailable) return 'Connector unavailable'
  const retry = `\`agent op ${id} retry\``
  if (unverifiable) return keyed ? `${retry} (no lookup)` : 'no lookup: check by hand'
  const link = `\`agent op ${id} link <external-ref>\``
  return keyed ? `${retry} or ${link}` : `${link} (no idempotency key: link only)`
}

/** Operator-readable uncertain-operations block, shared by the channel message and `agent status`. */
export function presentUncertainOperations(ops: readonly UncertainOperationView[]): string {
  if (ops.length === 0) return 'No uncertain operations.'
  return [
    `:warning: ${ops.length} uncertain operation${ops.length === 1 ? '' : 's'} — outcome unknown, not repeated automatically:`,
    ...ops.map(o => `• #${o.id} \`${untrusted(o.type)}\` — ${resolutionOf(o)}`),
  ].join('\n')
}

/** The conversation state shown by `status`. Cost is not tracked until sandboxes land (epic #6). */
export interface StatusView {
  readonly repo: string
  readonly channelId: string
  readonly pending: number
  /** The thread's sandbox; omitted where none is kept between runs. */
  readonly sandbox?: 'none' | 'active' | 'idle' | 'stopped'
  /** Connector availability, queue depth and blocks (omitted when none are tracked). */
  readonly connectors?: readonly ConnectorStatusView[]
  /** Budget used/limits and active budget blocks, in micro-dollars; absent ⇒ not tracked. */
  readonly budget?: BudgetView
  /** Uncertain external writes; omitted or empty ⇒ nothing shown. */
  readonly uncertain?: readonly UncertainOperationView[]
}

export interface BudgetView {
  readonly used: { readonly run: number; readonly job: number; readonly day: number }
  readonly limits: { readonly run?: number; readonly job?: number; readonly day?: number }
  readonly blocks: readonly { readonly scope: string; readonly reason: string }[]
  readonly month?: { readonly provider: string; readonly used: number; readonly cap: number }
}

const usd = (micro: number): string => `$${(Math.trunc(micro / 10_000) / 100).toFixed(2)}`

const budgetLine = (label: string, used: number, limit: number | undefined): string =>
  `${label} ${usd(used)}${limit === undefined ? '' : ` / ${usd(limit)}`}`

/** Thread message for a placed `budget` block — distinct from other block types. */
export function presentBudgetBlock(block: {
  readonly reason: string
  readonly binding?: string
}): string {
  const clears = block.binding === 'month' ? '' : ' Budget blocks clear at midnight (Europe/Rome).'
  return `:no_entry: Budget block: ${untrusted(block.reason)}. The request was not sent to the model.${clears}`
}

export interface ConnectorStatusView {
  readonly name: string
  readonly status: 'available' | 'unavailable'
  readonly reason?: 'revoked' | 'transient-timeout'
  readonly queued: number
}

const REASON_TEXT = {
  revoked: 'key revoked — a new key is needed',
  'transient-timeout': 'not responding',
} as const

/** In-thread notice of a connector state change: outage (work kept) or recovery. */
export function presentConnectorNotice(
  n:
    | { connector: string; event: 'unavailable'; reason: 'revoked' | 'transient-timeout' }
    | { connector: string; event: 'recovered' },
): string {
  const name = `\`${untrusted(n.connector)}\``
  if (n.event === 'recovered') return `${name} is back. Queued work is resuming.`
  return n.reason === 'revoked'
    ? `${name} is unavailable: ${REASON_TEXT.revoked}. Its skills are blocked; queued work is kept.`
    : `${name} is unavailable: ${REASON_TEXT[n.reason]}. Queued work is kept and resumes when it returns.`
}

const APP_MISSING_TEXT = {
  'not-installed': 'The GitHub App is not installed on this repository.',
  suspended: 'The GitHub App installation for this repository is suspended.',
  'permission-not-granted': 'The GitHub App is missing required repository permissions.',
} as const

export function presentGitHubAppMissing(cause: keyof typeof APP_MISSING_TEXT, installUrl: string) {
  return `${APP_MISSING_TEXT[cause]} Manage the installation at ${installUrl}`
}

/** GitHub could not be reached: nothing was started, so the member must resend. */
export function presentGitHubUnreachable() {
  return 'GitHub is unreachable right now. Your request was not started. Please resend it in a moment.'
}

/** In-thread presentation of the conversation state (deterministic, no model). */
export function presentStatus(view: StatusView): string {
  const b = view.budget
  const cost = b
    ? [
        `• Budget: ${budgetLine('run', b.used.run, b.limits.run)} · ${budgetLine('job', b.used.job, b.limits.job)} · ${budgetLine('day', b.used.day, b.limits.day)}${b.month ? ` · month (${b.month.provider}) ${usd(b.month.used)} / ${usd(b.month.cap)}` : ''}`,
        `• Budget blocks: ${b.blocks.length === 0 ? 'none' : b.blocks.map(x => `${untrusted(x.scope)} (${untrusted(x.reason)})`).join('; ')}`,
      ]
    : ['• Cost: not tracked yet (0)']
  return [
    'Conversation status:',
    `• Repository: \`${view.repo}\``,
    `• Channel: ${view.channelId}`,
    ...(view.sandbox ? [`• Sandbox: ${view.sandbox}`] : []),
    `• Pending inputs: ${view.pending}`,
    ...cost,
    ...(view.connectors ?? []).map(c => {
      const state =
        c.status === 'available'
          ? 'available'
          : `unavailable (${REASON_TEXT[c.reason ?? 'transient-timeout']})`
      return `• Connector \`${untrusted(c.name)}\`: ${state}, queued: ${c.queued}${c.status === 'unavailable' && c.reason === 'revoked' ? ', skills blocked' : ''}`
    }),
    ...(view.uncertain?.length ? [presentUncertainOperations(view.uncertain)] : []),
  ].join('\n')
}

/** In-thread notice that the job waits for a free skill-run slot (AC-2). */
export function presentQueued(position: number): string {
  return `Queued, position ${position}. I'll start it as soon as a run slot frees up.`
}

/** In-thread update that a queued job has been admitted and started (AC-3). */
export function presentQueuedStarted(): string {
  return `A run slot freed up — your job has started.`
}

/** In-thread notice that admission refused the job for lack of disk/memory (AC-4). */
export function presentAtCapacity(): string {
  return `The service is at capacity (low disk or memory), so I didn't start this. Nothing was dropped silently — please try again later.`
}

/** In-thread notice that an edited message was already acted on; `redo` is suggested, not asserted to exist. */
export function presentAlreadyActedOn(): string {
  return `That message was already acted on, so the edit doesn't change it. Ask me again (or use \`redo\` if available) to re-run with your new wording.`
}

/** `stop` confirmed: the run was revoked and stopped (AC1). */
export function presentStopConfirmed(): string {
  return `Stopped. I've revoked the run and blocked this job — your queued inputs are kept. Send \`resume\` to continue.`
}

/** `stop` between runs: only the idle sandbox ended, and nothing is blocked. */
export function presentIdleSandboxStopped(): string {
  return `Stopped the idle sandbox. The next request that needs code starts a new one.`
}

export function presentPatch(
  outcome: { status: 'saved'; name: string; expiresAt: number } | { status: 'failed' },
): string {
  if (outcome.status === 'failed') return 'Sandbox changes were not saved as a patch.'
  const expiry = new Date(outcome.expiresAt).toISOString().slice(0, 16).replace('T', ' ')
  return `Saved sandbox changes as a patch. Send \`restore ${untrusted(outcome.name)}\` in this channel before it expires on ${expiry} UTC.`
}

/** `stop` on an already-stopped job: idempotent confirmation (AC3). */
export function presentAlreadyStopped(): string {
  return `This job is already stopped. Send \`resume\` to continue.`
}

/** `resume` confirmed and the job can be worked again (AC2). */
export function presentResumeConfirmed(): string {
  return `Resumed. This job can be worked again.`
}

/** `resume` lifted `manual_stop` but another block remains (AC4). */
export function presentResumeStillBlocked(): string {
  return `I've lifted the manual stop, but this job is still blocked by something else — it won't proceed yet.`
}

/** `resume` with no `manual_stop`: nothing to resume (AC5). */
export function presentNothingToResume(): string {
  return `There's nothing to resume — this job isn't manually stopped.`
}

/** `stop` on a done/closed job: no-op notice, no state change. */
export function presentJobClosed(): string {
  return `This job is already finished — there's nothing to stop.`
}

/** A refused command from an unauthorized user: side-effect-free (AC6). */
export function presentUnauthorizedCommand(): string {
  return `You're not authorized to run that command in this channel.`
}

/** `redo` is stopping the run and saving before the new run starts. */
export function presentRedoStarted(): string {
  return `Stopped and saved. Starting a new run now.`
}

/** `redo` could not stop the run: nothing else happened. */
export function presentRedoStopFailed(): string {
  return `I couldn't stop the current run, so I didn't start a new one. Retry \`stop\`, then \`redo\`.`
}

/** `redo`/`close` found the save unverified: nothing was started or archived. */
export function presentSaveFailed(action: 'redo' | 'close', reason: string): string {
  return action === 'close'
    ? `I couldn't verify the save (${reason}), so the job is NOT closed. The workspace is kept — retry \`close\`.`
    : `I couldn't verify the save (${reason}), so I didn't start a new run. The workspace is kept — retry \`redo\`.`
}

/** `close` asks for confirmation; nothing is archived until the button is clicked. */
export function presentClosePrompt(): string {
  return `Close this job? It is archived only after a verified save.`
}

/** `close` archived the job after a verified save. */
export function presentClosed(): string {
  return `Saved and verified. This job is closed. Send \`reopen\` to continue it.`
}

/** `close` on an already-closed job. */
export function presentAlreadyClosed(): string {
  return `This job is already closed. Send \`reopen\` to continue it.`
}

/** `close` while a run is still active: stop first. */
export function presentCloseNeedsStop(): string {
  return `A run is still active. Send \`stop\` first, then \`close\`.`
}

/** `close`/`redo`/`reopen` on a thread with no job. */
export function presentNoJob(): string {
  return `There's no job in this thread.`
}

/** `reopen` created a new generation. */
export function presentReopened(generation: number): string {
  return `Reopened as generation ${generation}. You can start a new run.`
}

/** `reopen` on a job that is not closed. */
export function presentNotClosed(): string {
  return `This job isn't closed, so there's nothing to reopen.`
}

/** The `close` button was cancelled. */
export function presentCloseCancelled(): string {
  return `Close cancelled. The job is unchanged.`
}

/** Notice after an expired `close` button was clicked. */
export function presentCloseExpired(): string {
  return `This close confirmation has expired, so nothing was archived. Send \`close\` again.`
}

/** `close refusal` settled the thread's unconfirmed refusals on the admin's declaration. */
export function presentRefusalsClosed(count: number): string {
  return `Closed ${count} unconfirmed ${count === 1 ? 'refusal' : 'refusals'}, not resent.`
}

/** `close refusal` on a thread with nothing to close. */
export function presentNoUnconfirmedRefusal(): string {
  return `There's no unconfirmed refusal in this thread.`
}

/** `close refusal` without a declaration: nothing was closed. */
export function presentCloseRefusalUsage(): string {
  return `Nothing was closed. Send \`close refusal: <what you verified>\`.`
}

/** A run blocked by crash recovery, with the external writes already performed. */
export interface RecoveryBlockView {
  readonly runId: string
  readonly writes: readonly {
    readonly type: string
    readonly status: string
    readonly detail?: string
  }[]
}

/** Post-recovery message: per blocked run, the writes already done (empty-safe). */
export function presentRecoveryBlocks(blocks: readonly RecoveryBlockView[]): string {
  if (blocks.length === 0) return ''
  const lines = blocks.flatMap(block => [
    `• Run ${block.runId}: automatic replay blocked.`,
    ...(block.writes.length === 0
      ? ['  (no write details available)']
      : block.writes.map(
          write =>
            `  - ${write.type} (${write.status})${write.detail === undefined ? '' : `: ${write.detail}`}`,
        )),
  ])
  return `After a restart I blocked ${blocks.length} run(s) that had already written externally. Writes already done:\n${lines.join('\n')}\nCheck them, then unblock to decide.`
}

/** What `model` / `effort` replies describe: the value in effect and where it comes from. */
export interface SettingView {
  readonly field: 'model' | 'effort'
  readonly action: 'show' | 'set' | 'clear'
  /** The value in effect; absent for an effort left to the provider default. */
  readonly value?: string | undefined
  readonly origin: 'thread' | 'channel' | 'default'
  readonly allowed: readonly string[]
  /** The model in effect is no longer allowed. */
  readonly unavailable?: boolean
  /** An effort is in effect but the model does not take one. */
  readonly notSent?: boolean
}

/** Refused `model` / `effort` value: nothing saved, the value itself is never echoed. */
export function presentSettingRefused(field: 'model' | 'effort', allowed: readonly string[]) {
  return `Not saved: that ${field} is not allowed. Allowed: ${codeList(allowed)}.`
}

const EFFORT_NOT_SENT = 'The current model takes no effort, so it is not sent.'

/** Reply to a `model` / `effort` show, set or clear. */
export function presentSetting(view: SettingView): string {
  const { field, action, value, origin, allowed } = view
  if (view.unavailable) {
    const pick = `Use \`${field} <value>\` to pick one`
    return origin === 'channel'
      ? `The channel default ${field} is no longer available. Allowed: ${codeList(allowed)}. ${pick} for this thread, or ask a channel admin to change it.`
      : `The thread ${field} is no longer available. Allowed: ${codeList(allowed)}. ${pick} or \`${field} default\` to reset.`
  }
  const prefix = { show: '', set: 'Saved. ', clear: 'Cleared. ' }[action]
  const current = value === undefined ? 'provider default' : `\`${value}\` (${origin})`
  const note = view.notSent ? ` ${EFFORT_NOT_SENT}` : ''
  const choices = action === 'show' ? ` Allowed: ${codeList(allowed)}.` : ''
  return `${prefix}${field === 'model' ? 'Model' : 'Effort'}: ${current}.${note}${choices}`
}

/** The signed console link; single use. */
export function presentLinkIssued(url: string, minutes: number): string {
  return `Open ${link('this link', url)} to link your Google account. It works once, for ${minutes} minutes. Then confirm here in the thread.`
}

/** The signed Tune address, for its requester only. */
export function presentTuneIssued(url: string, minutes: number): string {
  return `Open ${link('Tune', url)} to change the model, effort, Connectors and repository of this thread. The link is yours only and works for ${minutes} minutes.`
}

type TuneValue = Resolved<string | readonly string[] | undefined>

function tuneValue({ value, level }: TuneValue): string {
  const ids = typeof value === 'string' ? [value].filter(Boolean) : value
  const shown = ids
    ? ids.map(id => `\`${untrusted(id)}\``).join(', ') || 'none'
    : 'provider default'
  return level === 'thread' ? shown : `${shown} (default)`
}

/** The one note of an applied Tune save: who changed what, old to new. */
export function presentTuneNote(
  userId: string,
  changes: readonly {
    field: 'model' | 'effort' | 'connectors' | 'repo' | 'environment'
    from: TuneValue
    to: TuneValue
  }[],
  effortNotSent: boolean,
): string {
  const names = {
    model: 'Model',
    effort: 'Effort',
    connectors: 'Connectors',
    repo: 'Repository',
    environment: 'Environment',
  }
  return [
    `${mention(userId)} changed the settings of this thread:`,
    ...changes.map(c => `${names[c.field]}: ${tuneValue(c.from)} → ${tuneValue(c.to)}`),
    ...(effortNotSent ? [EFFORT_NOT_SENT] : []),
  ].join('\n')
}

export function presentLinked(email: string): string {
  return `You are already linked to ${untrusted(email)}.`
}

export function presentLinkDisabled(): string {
  return 'Linking is not configured here. Ask an operator to set it up.'
}

/** The question in the thread: only the link's chat user may confirm. */
export function presentLinkPrompt(email: string): string {
  return `Link this chat user to the Google account ${untrusted(email)}? Confirm only if it is yours.`
}

export function presentLinkConfirmed(email: string): string {
  return `Linked to ${untrusted(email)}.`
}

export function presentLinkCancelled(): string {
  return 'Nothing was linked. Send `link` to start again.'
}

/** Expired or already used confirmation. */
export function presentLinkExpired(): string {
  return 'This link confirmation expired or was already used, so nothing was linked. Send `link` again.'
}

export function presentLinkAlreadyLinked(): string {
  return 'Nothing was linked: this user or that Google account is already linked. Send `unlink` first, then `link` again.'
}

/** The chat user was unlinked since the link was issued. */
export function presentLinkStale(): string {
  return 'Nothing was linked: the link is out of date. Send `link` again.'
}

export function presentLinkFailed(): string {
  return 'Nothing was linked: something went wrong. Send `link` again.'
}

/** Notice for a click by anyone but the link's chat user (≤ 200 characters; no mention of admins). */
export function presentLinkRefused(): string {
  return 'Only the chat user this link was issued for can answer this. Send `link` to link your own account.'
}

export function presentNotLinked(): string {
  return 'Nothing to unlink: this user is not linked. Send `link` to link a Google account.'
}

/** The question in the thread: only the linked chat user may confirm. */
export function presentUnlinkPrompt(email: string): string {
  return `Unlink this chat user from the Google account ${untrusted(email)}?`
}

export function presentUnlinked(): string {
  return 'Unlinked. Send `link` to link a Google account again.'
}

export function presentUnlinkCancelled(): string {
  return 'Nothing was unlinked.'
}

/** The link changed since the question was asked. */
export function presentUnlinkStale(): string {
  return 'Nothing was changed: this user is not linked any more. Send `link` to link again.'
}

export function presentUnlinkFailed(): string {
  return 'Nothing was unlinked: something went wrong. Send `unlink` again.'
}

/** Notice for a click by anyone but the linked chat user (≤ 200 characters). */
export function presentUnlinkRefused(): string {
  return 'Only the linked chat user can answer this. Send `unlink` to unlink your own account.'
}

/** Notice after an expired unlink confirmation was clicked. */
export function presentUnlinkClickExpired(): string {
  return 'This confirmation has expired, so nothing was unlinked. Send `unlink` again.'
}

/** Notice after an expired confirmation was clicked. */
export function presentLinkClickExpired(): string {
  return 'This confirmation has expired, so nothing was linked. Send `link` again.'
}
