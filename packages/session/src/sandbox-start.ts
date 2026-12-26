import { resolveEffectiveEnvironment } from '@learnn/collaboration'
import {
  planSandboxStart,
  type ProposeMemory,
  type SandboxResult,
  type SandboxSnapshot,
  type StartJobRequest,
  type StartPlan,
} from '@learnn/execution'
import {
  sandboxProviderOf,
  type AgentId,
  type EnvironmentStore,
  type Logger,
  type SandboxProviderName,
  type ThreadKey,
  type ThreadSettingsStore,
} from '@learnn/shared'
import { openSandboxConversation, type SandboxConversationDeps } from './sandbox-conversation.js'
import { jobKey } from './job-key.js'
import type { ModelSettingsDeps } from './settings-command.js'
import { threadSandboxRun, type ThreadSandboxes } from './thread-sandbox.js'

export interface SandboxPlannerDeps extends ModelSettingsDeps {
  environments: Pick<EnvironmentStore, 'listEnvironments' | 'getOrgDefaultEnvironment'>
  /** The agents this deployment can run. */
  agents: () => readonly AgentId[] | Promise<readonly AgentId[]>
  /** The configured provider of a channel, for a deployment without environments. */
  legacy: (channelId: string) => SandboxProviderName
}

export interface SandboxPlanner {
  /** Read on every start: thread, channel and org choices, and the providers in force. */
  plan(thread: ThreadKey): Promise<StartPlan>
  /** Where the thread's sandbox runs, even when a new one could not start: a stop must reach it. */
  providerOf(thread: ThreadKey): Promise<SandboxProviderName>
}

export function sandboxPlanner(deps: SandboxPlannerDeps): SandboxPlanner {
  const read = async (thread: ThreadKey) => {
    const [saved, channel, orgDefault, environments] = await Promise.all([
      deps.threads.getThreadSettings(thread),
      deps.channels.getChannelDefaults(thread.channelId),
      deps.environments.getOrgDefaultEnvironment(),
      deps.environments.listEnvironments(),
    ])
    const effective = resolveEffectiveEnvironment({
      thread: saved.environmentId,
      channel: channel?.environmentId,
      orgDefault,
      environments,
      // The plan checks it with the thread's own model.
      check: () => undefined,
    })
    return { saved, effective, environments }
  }
  const legacy = (thread: ThreadKey) => deps.legacy(thread.channelId)
  return {
    async plan(thread) {
      const { saved, effective, environments } = await read(thread)
      if (effective && 'invalid' in effective) {
        const id = effective.invalid
        const allowed = environments.map(e => e.name)
        return { ok: false, refusal: { environment: id, field: 'environment', value: id, allowed } }
      }
      return planSandboxStart({
        environment: effective?.environment,
        thread: saved,
        access: await deps.access(),
        agents: await deps.agents(),
        legacy: () => legacy(thread),
      })
    },
    async providerOf(thread) {
      const { saved, effective } = await read(thread)
      const chosen = effective && 'environment' in effective && effective.environment.agent
      const agent = saved.lockedAgent ?? chosen
      return agent ? sandboxProviderOf[agent] : legacy(thread)
    },
  }
}

/** A planned conversation run. Serializable, but for the memory callback. */
export interface ConversationRun {
  thread: ThreadKey
  repo: string
  prompt: string
  patch?: StartJobRequest['patch']
  /** The member who asked; absent ⇒ no Connector tools. */
  userId?: string
  snapshot?: SandboxSnapshot | undefined
  /** Only inputs before this request are eligible when the runner starts. */
  before?: { eventId: string; eventTs: string }
  /** What the thread said and got before, for a sandbox without memory of it. */
  context?: string | undefined
  /** The channel's plugin skills, when another process resolved them. */
  plugins?: StartJobRequest['plugins']
}

type ThreadLocks = Pick<ThreadSettingsStore, 'lockRepository' | 'lockSandbox'>

/** The sandbox exists: its thread keeps the repository and what the agent fixes. */
export async function lockThread(
  threads: ThreadLocks,
  { thread, repo, snapshot }: Pick<ConversationRun, 'thread' | 'repo' | 'snapshot'>,
): Promise<void> {
  await threads.lockRepository(thread, repo)
  if (snapshot) await threads.lockSandbox(thread, snapshot)
}

export interface ConversationDeps {
  sandbox: SandboxConversationDeps
  threads?: ThreadLocks | undefined
  /** Where the sandbox of each thread is recorded; absent ⇒ none is kept. */
  sandboxes?: ThreadSandboxes | undefined
  logger: Logger
}

function startRequest(
  { thread, repo, prompt, userId, snapshot, plugins, patch }: ConversationRun,
  proposeMemory?: ProposeMemory,
): StartJobRequest {
  return {
    channelId: thread.channelId,
    repo,
    prompt,
    ...(patch && { patch }),
    ...(userId && { requester: { ...thread, userId } }),
    ...(plugins && { plugins }),
    ...(snapshot && { snapshot }),
    ...(proposeMemory && { proposeMemory }),
  }
}

/** Opens or continues the thread's sandbox, locks the thread once it started, and waits for its end. */
export async function runConversation(
  { sandbox, threads, sandboxes, logger }: ConversationDeps,
  run: ConversationRun,
  {
    reaction,
    proposeMemory,
  }: {
    reaction?: Promise<void> | undefined
    proposeMemory?: ProposeMemory | undefined
  } = {},
): Promise<void> {
  const { thread, repo, snapshot, context } = run
  const conversation = jobKey(thread)
  const kept = sandboxes && threadSandboxRun(sandboxes, { conversation, snapshot, context, logger })
  let result: SandboxResult | undefined
  try {
    const opened = await openSandboxConversation(
      { ...sandbox, ...kept },
      startRequest(run, proposeMemory),
      thread,
      reaction,
    )
    if (!opened.ok) return
    // A lock that cannot be written must not abandon the run.
    if (threads)
      await lockThread(threads, { thread, repo, snapshot }).catch((err: unknown) =>
        logger.error({ event: 'thread.lock.failed', err }, 'thread settings not locked'),
      )
    result = await opened.conversation.ended
  } finally {
    await kept?.end(result)
  }
}
