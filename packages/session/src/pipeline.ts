import type { AppConfig, Logger } from '@learnn/shared'
import type { PendingInputs } from '@learnn/collaboration'
import type { ConnectorStateStore, GitHubBacklogApi, RepoRef, WorkQueue } from '@learnn/connectors'
import {
  ingestThreadMessage,
  isBoundChannel,
  isModelInput,
  isThreadControl,
  parseSkillCommand,
  presentAnswer,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  presentAttachmentsIgnored,
  presentAlreadyActedOn,
  presentInputQueued,
  presentSkillList,
  presentSkillUnavailable,
  type InputStore,
} from '@learnn/collaboration'
import {
  isFromBotOrSelf,
  isNote,
  replyThreadTs,
  stripMention,
  type SlackMessageChange,
  type SlackMessageEvent,
  type SlackPublisher,
} from '@learnn/slack'
import { triageMention, isDeterministicCommand, type TriageOutcome } from './triage/index.js'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from './backlog.js'
import {
  handleSkillCommand,
  postStatus,
  type SkillCommandContext,
  type SkillCommandDeps,
} from './skills/dispatch.js'
import { generateReply, type AnthropicClient } from './coordinator.js'
import type { ThreadRuns } from './next-run-input.js'

export interface MentionPipelineDeps {
  config: AppConfig
  inputs: InputStore
  /** Service-wide in-flight requests and their registered replies. */
  runs?: ThreadRuns
  /** Standalone queues from before replies referenced registered inputs. */
  pending?: PendingInputs
  anthropic: AnthropicClient
  publisher: SlackPublisher
  /** Read-only PM-tool connector used to ground backlog answers. */
  backlog: GitHubBacklogApi
  logger: Logger
  /** Deterministic `run`/`skills`/`status` handling; absent ⇒ status answered, skills/run get a none-available notice. */
  /** Connector state + queue read model: `status` reports it and blocks skills on revoked connectors. */
  connectors?: { state: ConnectorStateStore; queue: WorkQueue }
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
  const result = await generateReply(deps.anthropic, withContext(deps, conv, prompt))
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
  const publisher: SlackPublisher = {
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
 * answer path or a "sandbox needed" deferral. No external write, no sandbox is
 * ever created here (AC-4); deterministic commands bypass triage (AC-3).
 */
export async function handleMention(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
): Promise<void> {
  if (!isBoundChannel(deps.config, event.channelId)) return
  const { botUserId } = deps.config.slack
  if (isFromBotOrSelf(event, botUserId) || ignoredText(event.text, botUserId)) return
  const threadTs = replyThreadTs(event)
  const registered = deps.inputs.register({
    teamId: event.teamId,
    channelId: event.channelId,
    eventId: event.eventId,
    threadTs,
    text: event.text,
    authorId: event.userId,
    eventTs: event.ts,
    messageTs: event.ts,
    attachmentNoticePending: !!event.hasAttachments,
  })
  if (!registered.isNew) return
  await routeInput(deps, event, registered.inputId)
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

async function deliver(
  deps: MentionPipelineDeps,
  event: SlackMessageEvent,
  mode?: 'command-only',
): Promise<void> {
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
      await processMention(deps, event, threadTs, prompt)
      break
    }
    let reroute = false
    const ctx: SkillCommandContext = {
      channelId: event.channelId,
      threadTs,
      repo: deps.config.channel.repo,
      registered: true,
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
    await routeCommand(deps, ctx, prompt, claim)
    if (!reroute) break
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

  const conv = {
    teamId: event.teamId,
    channelId: event.channelId,
    threadTs,
    eventId: event.eventId,
    authorId: event.userId,
    eventTs: event.ts,
  }
  const text = await replyFor(deps, outcome, conv, prompt)
  if (text === null) return
  await deps.publisher.publishInThread({ channelId: event.channelId, threadTs, text })
}

function applyEdit(deps: MentionPipelineDeps, change: SlackMessageChange) {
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
  deps: MentionPipelineDeps,
  change: SlackMessageChange,
): Promise<void> {
  if (!isBoundChannel(deps.config, change.channelId)) return
  const { channelId, messageTs } = change
  if (change.kind === 'deleted') {
    if (deps.pending?.remove(channelId, messageTs, change) === 'removed') return
    deps.inputs.remove(change)
    return
  }
  const threadTs = change.threadTs ?? messageTs
  if (applyEdit(deps, { ...change, threadTs }) !== 'acted-on') return
  await deps.publisher.publishInThread({
    channelId,
    threadTs,
    text: presentAlreadyActedOn(),
  })
}
