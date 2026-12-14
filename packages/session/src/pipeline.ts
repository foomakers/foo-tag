import type { MemoryProposals, ProposeMemory } from '@learnn/execution'
import type { AppConfig, Logger } from '@learnn/shared'
import type { PendingInputs } from '@learnn/collaboration'
import type { ConnectorStateStore, GitHubBacklogApi, RepoRef, WorkQueue } from '@learnn/connectors'
import {
  ingestThreadMessage,
  authorize,
  isBoundChannel,
  isModelInput,
  isThreadControl,
  parseSkillCommand,
  presentAnswer,
  presentBudgetBlock,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  presentAttachmentsIgnored,
  presentAlreadyActedOn,
  presentInputQueued,
  presentSkillList,
  presentSkillUnavailable,
  presentUnauthorized,
  type AllowlistStore,
  type InputStore,
  type BudgetView,
} from '@learnn/collaboration'
import {
  isFromBotOrSelf,
  isNote,
  isActionableMention,
  publishRefusal,
  replyThreadTs,
  stripMention,
  type SlackMessageChange,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { openSandboxConversation, type SandboxConversationDeps } from './sandbox-conversation.js'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from './backlog.js'
import {
  handleSkillCommand,
  postStatus,
  type SkillCommandContext,
  type SkillCommandDeps,
} from './skills/dispatch.js'
import { BudgetRefusal, generateReply, type AnthropicClient } from './coordinator.js'
import type { ThreadRuns } from './next-run-input.js'

export interface MentionPipelineDeps {
  config: AppConfig
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  memory?: MemoryProposals
  inputs: InputStore
  /** Service-wide in-flight requests and their registered replies. */
  runs?: ThreadRuns
  /** Standalone queues from before replies referenced registered inputs. */
  pending?: PendingInputs
  anthropic: AnthropicClient
  /** Per-event run scope (client, budget, sandbox): each delivered event, queued or not, is its own run. */
  scope?: (
    event: SlackMessageEvent,
  ) => Pick<MentionPipelineDeps, 'anthropic' | 'budget' | 'sandbox'>
  publisher: Pick<SlackPublisher, 'publishInThread'>
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi
  sandbox?: SandboxConversationDeps
  /** Resolves once the acknowledgement reaction is visible; set per delivery by handleMention. */
  reaction?: Promise<void>
  logger: Logger
  /** Budget view for `status` (read-only). */
  budget?: () => BudgetView
  /** Connector state + queue read model: `status` reports it and blocks skills on revoked connectors. */
  connectors?: { state: ConnectorStateStore; queue: WorkQueue }
  /** Deterministic `run`/`skills`/`status` handling; absent ⇒ status answered, skills/run get a none-available notice. */
  commands?: Omit<SkillCommandDeps, 'inputs' | 'publisher' | 'botName' | 'logger'>
}

/** Parse the bound channel's `owner/name` repo string into a connector ref. */
export function parseRepo(repo: string): RepoRef {
  const slash = repo.indexOf('/')
  if (slash < 0) return { owner: repo, name: '' }
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }
}

/**
 * A backlog question is routed deterministically to the PM-tool connector (no
 * model call); a write part is declined and the read-only portion answered.
 */
async function backlogReply(deps: MentionPipelineDeps, prompt: string): Promise<string> {
  return answerBacklog(
    {
      backlog: deps.backlog,
      repo: parseRepo(deps.config.channel.repo),
      botName: deps.config.slack.botName,
      logger: deps.logger,
    },
    parseBacklogQuery(prompt),
  )
}

/** Most recent prior inputs of a conversation included as context (bounds prompt growth). */
export const CONTEXT_LIMIT = 10

/** The conversation a mention belongs to, and the live event (excluded from its own context). */
interface Conversation {
  teamId: string
  channelId: string
  threadTs: string
  eventId: string
  proposeMemory?: ProposeMemory | undefined
  /** Author of the live event. */
  authorId: string
  /** Slack ts of the live event: context only lists inputs sent before it. */
  eventTs: string
}

/** Slack ts order (seconds, then microseconds) — lexical compare breaks on differing digit counts. */
const tsKey = (ts: string): [number, number] => {
  const [s = '0', u = '0'] = ts.split('.')
  return [Number(s), Number(u.padEnd(6, '0'))]
}
const sentBefore = (a: { eventTs?: string; eventId: string }, conv: Conversation): boolean => {
  const [as, au] = tsKey(a.eventTs ?? '0')
  const [bs, bu] = tsKey(conv.eventTs)
  return as !== bs ? as < bs : au !== bu ? au < bu : a.eventId < conv.eventId
}

/** Author tag shown to the model; untagged when the author is unknown (legacy rows). */
const tagged = (authorId: string | undefined, text: string): string =>
  authorId === undefined || authorId === '' ? text : `<@${authorId}>: ${text}`

function ignoredText(text: string, botUserId: string): boolean {
  return isNote(text, botUserId) || isThreadControl(stripMention(text, botUserId))
}

/** Prepend a conversation's earlier inputs (send order by event ts) to the prompt; the send-order cutoff precedes the window; none ⇒ unchanged. */
function withContext(deps: MentionPipelineDeps, conv: Conversation, prompt: string): string {
  const prior = deps.inputs
    .readConversation({
      ...conv,
      beforeEventId: conv.eventId,
      limit: Number.MAX_SAFE_INTEGER,
      excludeRevoked: true,
      deliveredOnly: true,
    })
    .filter(
      i => sentBefore(i, conv) && isModelInput(stripMention(i.text, deps.config.slack.botUserId)),
    )
    .slice(-CONTEXT_LIMIT)
    .map(i => tagged(i.authorId, stripMention(i.text, deps.config.slack.botUserId)))
  if (prior.length === 0) return prompt
  return `Earlier in this conversation (in send order):\n${prior.map(t => `- ${t}`).join('\n')}\n\nCurrent message:\n${tagged(conv.authorId, prompt)}`
}

/** Compose the read-only answer for an answerable (or the answerable part of a mixed) request. */
async function answerText(
  deps: MentionPipelineDeps,
  conv: Conversation,
  prompt: string,
): Promise<string | null> {
  const result = await generateReply(
    deps.anthropic,
    withContext(deps, conv, prompt),
    conv.proposeMemory,
  )
  return result.ok ? result.text : null
}

/** Turn a triage outcome into the thread-reply text (null = post nothing). */
async function replyFor(
  deps: MentionPipelineDeps,
  outcome: TriageOutcome,
  conv: Conversation,
  prompt: string,
): Promise<string | null> {
  const botName = deps.config.slack.botName
  switch (outcome.kind) {
    case 'bypass':
      return null // deterministic command: handled elsewhere, triage does not reply
    case 'clarify':
      return presentClarification(botName)
    case 'sandbox-needed':
      return presentSandboxNeeded(outcome.deferred)
    case 'notice':
      return presentError(botName)
    case 'answer': {
      const answer = await answerText(deps, conv, prompt)
      return answer === null ? presentError(botName) : presentAnswer(answer)
    }
    case 'mixed': {
      const answer = await answerText(deps, conv, prompt)
      return answer === null ? presentError(botName) : presentMixed(answer, outcome.deferred)
    }
  }
}

/** Deterministic `run`/`skills`/`status` handling; true when handled (no triage). */
async function routeCommand(
  deps: MentionPipelineDeps,
  ctx: SkillCommandContext,
  prompt: string,
  claim: () => boolean,
): Promise<boolean> {
  // A command without a sandbox is acted on when its reply is dispatched.
  const publisher: MentionPipelineDeps['publisher'] = {
    async publishInThread(reply) {
      if (claim()) await deps.publisher.publishInThread(reply)
    },
  }
  if (deps.commands !== undefined) {
    return handleSkillCommand(
      {
        ...(deps.connectors ? { connectorState: deps.connectors.state } : {}),
        ...deps.commands,
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
        inputs: deps.inputs,
        publisher,
        ...(deps.budget && { budget: deps.budget }),
        botName: deps.config.slack.botName,
        logger: deps.logger,
      },
      ctx,
      prompt,
    )
  }
  const command = parseSkillCommand(prompt)
  if (command === null) return false
  // Unwired: no SkillSet/executor. status is answered; skills/run get a none-available notice.
  if (command.kind === 'status') {
    await postStatus(
      {
        inputs: deps.inputs,
        publisher,
        ...(deps.budget && { budget: deps.budget }),
        ...(deps.connectors ? { connectors: deps.connectors } : {}),
      },
      ctx,
    )
  } else {
    const text =
      command.kind === 'list' ? presentSkillList([]) : presentSkillUnavailable(command.skill)
    await publisher.publishInThread({ channelId: ctx.channelId, threadTs: ctx.threadTs, text })
  }
  return true
}

/**
 * The mention→triage→reply pipeline: bound-channel gate, input registration
 * (dedup collapses a retry), model-based triage, then route to the existing
 * answer path or a "sandbox needed" deferral. Triage itself writes nothing and
 * creates no sandbox (AC-4); a sandbox runs only for an authorized `run` command;
 * deterministic commands bypass triage (AC-3).
 * A claimed refusal retry keeps the original decision across grant changes.
 * Only authorized users enter registration, command dispatch or triage.
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  onRegistered?: () => Promise<void> | void,
): Promise<void> {
  if (!isBoundChannel(deps.config, event.channelId)) return
  const { botUserId } = deps.config.slack
  if (isFromBotOrSelf(event, botUserId) || ignoredText(event.text, botUserId)) return
  const threadTs = replyThreadTs(event)
  if (event.retryRefusal || !authorize(deps.allowlist, event.channelId, event.userId)) {
    return refuseUnauthorized(deps, event, threadTs)
  }
  const registered = deps.inputs.register({
    channelId: event.channelId,
    threadTs,
    teamId: event.teamId,
    eventId: event.eventId,
    text: event.text,
    authorId: event.userId,
    eventTs: event.ts,
    messageTs: event.ts,
    attachmentNoticePending: !!event.hasAttachments,
  })
  if (!registered.isNew) return
  if (!onRegistered) return routeInput(deps, event, registered.inputId)
  const reaction = Promise.resolve(onRegistered())
  // Nothing becomes visible before the acknowledgement reaction.
  const gated: MentionPipelineDeps = {
    ...deps,
    reaction,
    publisher: {
      publishInThread: async reply => {
        await reaction
        return deps.publisher.publishInThread(reply)
      },
    },
  }
  return routeInput(gated, event, registered.inputId)
}

/** Unauthorized: refuse a mention (or its retry); other thread replies are dropped silently. */
async function refuseUnauthorized(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
): Promise<void> {
  if (!event.retryRefusal && !isActionableMention(event, deps.config.slack.botUserId)) return
  await publishRefusal(deps.publisher, {
    channelId: event.channelId,
    threadTs,
    text: presentUnauthorized(),
  })
}

async function routeInput(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  inputId: number,
): Promise<void> {
  const { runs } = deps
  if (!runs) {
    if (deps.inputs.lease(event)) await deliver(deps, event)
    return
  }
  const { botUserId } = deps.config.slack
  const threadTs = replyThreadTs(event)
  const jobId = runs.activeJobId(event.channelId, threadTs, event.teamId)
  if (!jobId) {
    return runs.run({ ...event, inputId, botUserId }, next => deliver(deps, next))
  }
  if (isDeterministicCommand(stripMention(event.text, botUserId))) {
    // Reserve the position before a notice or sandbox startup can yield to another reply.
    runs.pending.append(jobId, event.text, { inputId }, botUserId)
    return deliverCommand(deps, runs, event, jobId)
  }
  await ingestThreadMessage(
    {
      pending: runs.pending,
      runs,
      publisher: deps.publisher,
      botUserId,
      isAuthorized: message => isBoundChannel(deps.config, message.channelId),
    },
    { ...event, threadTs, inputId },
  )
  if (event.hasAttachments) await notifyAttachments(deps, event)
}

async function deliverCommand(
  deps: MentionPipelineDeps,
  runs: ThreadRuns,
  event: SlackMessageEvent,
  jobId: string,
): Promise<void> {
  if (!deps.inputs.lease(event)) return
  const { channelId, teamId } = event
  const threadTs = replyThreadTs(event)
  let announce = false
  try {
    await deliver(deps, event, 'command-only')
  } finally {
    // Dispatch unlinks the row. A failed or edited command keeps its original position.
    const requeued = runs.pending.release(event)
    if (!runs.activeJobId(channelId, threadTs, teamId)) {
      // The original run stopped at this lease. Resume even if the command was consumed.
      await runs.drain(event, jobId, next => deliver(deps, next))
    } else {
      announce = requeued && runs.pending.listPending(jobId).length === 1
    }
  }
  if (announce) {
    await deps.publisher.publishInThread({ channelId, threadTs, text: presentInputQueued() })
  }
}

async function notifyAttachments(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
): Promise<void> {
  const current = deps.inputs.findByMessageTs({
    ...event,
    threadTs: replyThreadTs(event),
    messageTs: event.ts,
  })
  if (!current || ignoredText(current.text, deps.config.slack.botUserId)) return
  if (!deps.inputs.takeAttachmentNotice(event)) return
  try {
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs: replyThreadTs(event),
      text: presentAttachmentsIgnored(),
    })
  } catch (error) {
    deps.inputs.restoreAttachmentNotice(event)
    throw error
  }
}

/** Only the argument may change under an already authorized skill. */
function skillArgument(prompt: string, skill: string): string | false {
  if (prompt === '') return ''
  const command = parseSkillCommand(prompt)
  return command?.kind === 'run' && command.skill === skill ? command.input : false
}

type Command = NonNullable<ReturnType<typeof parseSkillCommand>>

function memoryFor(deps: MentionPipelineDeps, event: SlackMessageEvent, threadTs: string) {
  const source = { channelId: event.channelId, threadTs, authorId: event.userId }
  return event.userId ? deps.memory?.propose.bind(deps.memory, source) : undefined
}

/** A budget refusal replaces the reply with its block notice. */
async function processOrRefuse(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
  prompt: string,
): Promise<void> {
  try {
    await processMention(deps, event, threadTs, prompt)
  } catch (error) {
    if (!(error instanceof BudgetRefusal)) throw error
    await deps.publisher.publishInThread({
      channelId: event.channelId,
      threadTs,
      text: presentBudgetBlock(error.block),
    })
  }
}

function commandContext(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  command: Command,
  { latest, claim }: { latest: () => { text: string } | undefined; claim: () => boolean },
) {
  const { botUserId } = deps.config.slack
  const threadTs = replyThreadTs(event)
  const proposeMemory = memoryFor(deps, event, threadTs)
  let reroute = false
  const ctx: SkillCommandContext = {
    channelId: event.channelId,
    threadTs,
    repo: deps.config.channel.repo,
    registered: true,
    ...(proposeMemory && { proposeMemory }),
    consumeInput: () => {
      const current = latest()
      if (!current || command.kind !== 'run') return false
      const argument = skillArgument(stripMention(current.text, botUserId), command.skill)
      if (argument === false) {
        reroute = true
        return false
      }
      return claim() ? argument : false
    },
  }
  return { ctx, rerouted: () => reroute }
}

const scoped = (deps: MentionPipelineDeps, event: SlackMessageEvent): MentionPipelineDeps =>
  deps.scope ? { ...deps, ...deps.scope(event) } : deps

async function deliver(
  base: MentionPipelineDeps,
  event: SlackMessageEvent,
  mode?: 'command-only',
): Promise<void> {
  const deps = scoped(base, event)
  const threadTs = replyThreadTs(event)
  const key = { ...event, threadTs, messageTs: event.ts }
  const latest = () => deps.inputs.findByMessageTs(key)
  let consumed = false
  const claim = () => (consumed ||= deps.inputs.consume(event))
  const { botUserId } = deps.config.slack
  if (event.hasAttachments) await notifyAttachments(deps, event)
  let live: { text: string } | undefined = event.hasAttachments ? latest() : event
  while (live) {
    if (ignoredText(live.text, botUserId)) {
      deps.inputs.remove(key)
      return
    }
    const prompt = stripMention(live.text, botUserId)
    const command = parseSkillCommand(prompt)
    if (!command) {
      if (mode === 'command-only') return
      if (!claim()) return
      await processOrRefuse(deps, event, threadTs, prompt)
      break
    }
    const { ctx, rerouted } = commandContext(deps, event, command, { latest, claim })
    await routeCommand(deps, ctx, prompt, claim)
    if (!rerouted()) break
    // The old sandbox has stopped. Resolve the latest intent with fresh grants.
    live = latest()
  }
  if (consumed) deps.inputs.complete(event)
}

async function processMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  threadTs: string,
  prompt: string,
): Promise<void> {
  const proposeMemory = memoryFor(deps, event, threadTs)
  if (!isDeterministicCommand(prompt) && isBacklogQuestion(prompt)) {
    deps.logger.info(
      { event: 'triage.decision', outcome: 'backlog', eventId: event.eventId },
      'triage decision',
    )
    const text = await backlogReply(deps, prompt)
    await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
    return
  }

  const outcome = await triageMention({ anthropic: deps.anthropic, logger: deps.logger }, prompt, {
    eventId: event.eventId,
  })

  if (outcome.kind === 'sandbox-needed' && !outcome.deferOnly && deps.sandbox && event.userId) {
    return runSandbox(
      { ...deps, sandbox: deps.sandbox },
      event,
      { prompt, proposeMemory },
      deps.reaction ?? Promise.resolve(),
    )
  }

  const conv = {
    teamId: event.teamId,
    channelId: event.channelId,
    threadTs,
    eventId: event.eventId,
    proposeMemory,
    authorId: event.userId,
    eventTs: event.ts,
  }
  const text = await replyFor(deps, outcome, conv, prompt)
  if (text === null) return
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}

async function runSandbox(
  { sandbox, inputs, config }: MentionPipelineDeps & { sandbox: SandboxConversationDeps },
  event: SlackMessageEvent,
  { prompt, proposeMemory }: { prompt: string; proposeMemory: ProposeMemory | undefined },
  reaction: Promise<void>,
): Promise<void> {
  try {
    const opened = await openSandboxConversation(
      sandbox,
      {
        channelId: event.channelId,
        repo: config.channel.repo,
        prompt,
        ...(proposeMemory ? { proposeMemory } : {}),
      },
      { channelId: event.channelId, threadTs: replyThreadTs(event) },
      reaction,
    )
    if (opened.ok) await opened.conversation.done
  } catch (error) {
    // The sandbox has already handled this input. Recovery must not start another run.
    inputs.consume(event)
    inputs.complete(event)
    throw error
  }
}

type ChangeDeps = Pick<
  MentionPipelineDeps,
  'config' | 'allowlist' | 'inputs' | 'pending' | 'publisher'
>

function applyEdit(deps: ChangeDeps, change: SlackMessageChange) {
  const { channelId, messageTs, text = '' } = change
  const key = { ...change, botUserId: deps.config.slack.botUserId }
  const prompt = stripMention(text, key.botUserId)
  // A command or note may be edited back into a question before dispatch.
  if (deps.pending?.edit(channelId, messageTs, prompt, key) === 'replaced') {
    return 'replaced'
  }
  return deps.inputs.edit(key, text)
}

/**
 * Apply a user's edit/deletion of an earlier message to its registered input:
 * pending inputs change or vanish, acted-on ones stay immutable (edit → notice,
 * delete → revoked). Messages that were never inputs are no-ops.
 */
export async function handleMessageChange(
  deps: ChangeDeps,
  change: SlackMessageChange,
): Promise<void> {
  if (!isBoundChannel(deps.config, change.channelId)) return
  const { channelId, messageTs } = change
  if (change.kind === 'deleted') {
    if (deps.pending?.remove(channelId, messageTs, change) === 'removed') return
    deps.inputs.remove(change)
    return
  }
  // An edit is new content: a revoked author cannot rewrite a pending input (#21).
  if (!authorize(deps.allowlist, channelId, change.userId)) return
  const threadTs = change.threadTs ?? messageTs
  if (applyEdit(deps, { ...change, threadTs }) !== 'acted-on') return
  await deps.publisher.publishInThread({
    channelId,
    threadTs,
    text: presentAlreadyActedOn(),
  })
}
