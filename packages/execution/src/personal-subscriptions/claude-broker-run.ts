import { shareableAssistantText, type PersonalAnswer } from './assistant-answer.js'
import { claudeSubscriptionLogin, type PrivateClaudeTerminal } from './claude-sign-in.js'
import { PersonalRunCleanup } from './workspace-teardown.js'
import { runPersonalWorkspace } from './workspace.js'
import {
  personalWorkspaceWorkerCommand,
  PersonalWorkspaceBroker,
  type PersonalRunOwner,
  samePersonalRun,
} from './workspace-broker.js'
import { claudeWorkspaceToolName, createPrivateWorkspaceMcp } from './workspace-mcp.js'

export const pinnedClaudeCodeVersion = '2.1.358 (Claude Code)'

interface PrivateClaudeProcess {
  readonly lines: AsyncIterable<string>
  wait(): Promise<number>
  terminate(): Promise<void>
}

export interface BrokeredClaudeTerminal extends PrivateClaudeTerminal {
  readonly owner: PersonalRunOwner
  readonly privateHome: string
  readonly relayNode?: string
  /** Trusted terminal must query its own unmodified pinned binary in the private domain. */
  version(signal: AbortSignal): Promise<string>
  /** Launch with only its private native login configuration; prompt goes to stdin, never argv. */
  launch(
    args: readonly string[],
    prompt: string,
    signal: AbortSignal,
  ): Promise<PrivateClaudeProcess>
}

interface ClaudeRunOptions {
  readonly owner: PersonalRunOwner
  readonly terminal: BrokeredClaudeTerminal
  readonly lifecycle: Parameters<typeof runPersonalWorkspace>[0]
  readonly workspace: Omit<Parameters<typeof runPersonalWorkspace>[1], 'command'>
  readonly model: string
  readonly expiresAt: number
  readonly signal: AbortSignal
  /** Trusted composition, not a request, config toggle or supplied user claim. */
  readonly providerApproved: (owner: PersonalRunOwner) => Promise<boolean>
  readonly now?: () => number
}

function claudeArgs(config: string, model: string) {
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(model) || model.startsWith('-'))
    throw new Error('Invalid model')
  return [
    '-p',
    '--model',
    model,
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    config,
    '--setting-sources',
    'user',
    '--settings',
    JSON.stringify({
      disableAllHooks: true,
      disableClaudeAiConnectors: true,
      disableArtifact: true,
      autoMemoryEnabled: false,
    }),
    '--no-chrome',
    '--no-session-persistence',
    '--allowedTools',
    claudeWorkspaceToolName,
    '--permission-mode',
    'default',
    '--output-format',
    'stream-json',
    '--verbose',
  ]
}

function exclusiveBroker(value: Record<string, unknown>) {
  const { tools, mcp_servers: servers, permissionMode } = value
  if (
    permissionMode !== 'default' ||
    !Array.isArray(tools) ||
    tools.length !== 1 ||
    tools[0] !== claudeWorkspaceToolName
  )
    return false
  if (!Array.isArray(servers) || servers.length !== 1) return false
  const server = servers[0] as { name?: unknown; status?: unknown } | undefined
  return server?.name === 'footag_broker' && server.status === 'connected'
}

function storeClaudeAnswer(value: Record<string, unknown>, state: { answer?: string }) {
  const answer = shareableAssistantText(value['result'])
  if (answer !== undefined) state.answer = answer
}
function inspectEvent(
  value: Record<string, unknown>,
  state: { initialized: boolean; completed: boolean; answer?: string },
) {
  if (value['type'] === 'system' && value['subtype'] === 'init') {
    if (state.initialized || !exclusiveBroker(value)) return false
    state.initialized = true
  } else if (value['type'] === 'result') {
    if (
      !state.initialized ||
      state.completed ||
      value['subtype'] !== 'success' ||
      value['is_error'] !== false
    )
      return false
    state.completed = true
    storeClaudeAnswer(value, state)
  }
  return true
}

async function verifyEvents(
  process: PrivateClaudeProcess,
  signal: AbortSignal,
  answer?: PersonalAnswer,
) {
  const state: { initialized: boolean; completed: boolean; answer?: string } = {
    initialized: false,
    completed: false,
  }
  for await (const line of process.lines) {
    if (signal.aborted || line.length > 1024 * 1024) return false
    if (!inspectEvent(JSON.parse(line) as Record<string, unknown>, state)) return false
  }
  const success = state.initialized && state.completed && !signal.aborted
  if (success && state.answer !== undefined) answer?.(state.answer)
  return success
}

async function verifiedClaudeTurn(
  process: PrivateClaudeProcess,
  signal: AbortSignal,
  answer?: PersonalAnswer,
) {
  let terminating: Promise<void> | undefined
  const stop = () => (terminating ??= process.terminate())
  const abort = () => {
    void stop().catch(() => undefined)
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted || !(await verifyEvents(process, signal, answer))) return false
    return (await process.wait()) === 0 && !signal.aborted
  } catch {
    return false
  } finally {
    signal.removeEventListener('abort', abort)
    await stop()
  }
}

async function runBrokeredWorkspace(
  options: ClaudeRunOptions,
  prompt: string,
  signal: AbortSignal,
  { tracker, answer }: { tracker: PersonalRunCleanup; answer?: PersonalAnswer },
) {
  return tracker.trackWorkspace(
    runPersonalWorkspace(
      options.lifecycle,
      { ...options.workspace, command: personalWorkspaceWorkerCommand() },
      signal,
      (stdio, active) =>
        tracker.trackProvider(
          (async () => {
            const broker = new PersonalWorkspaceBroker(options.owner, stdio, active)
            const relay = await createPrivateWorkspaceMcp(
              options.workspace.trustedHome,
              options.owner,
              broker,
              {
                signal: active,
                ...(options.terminal.relayNode && { relayNode: options.terminal.relayNode }),
              },
            )
            try {
              if (active.aborted) return false
              const process = await options.terminal.launch(
                claudeArgs(relay.config, options.model),
                prompt,
                active,
              )
              return (
                (await verifiedClaudeTurn(process, active, answer)) && broker.integrityConfirmed
              )
            } finally {
              await relay.close()
            }
          })(),
        ),
    ),
  )
}

async function verifiedClaudeBinary(terminal: BrokeredClaudeTerminal, signal: AbortSignal) {
  try {
    if ((await terminal.version(signal)) === pinnedClaudeCodeVersion && !signal.aborted) return true
  } catch {
    // Do not expose native diagnostics.
  }
  await terminal.dispose().catch(() => {
    throw new Error('Private Claude home cleanup unconfirmed')
  })
  return false
}

/** Disabled composition candidate: no service registers it without verified provider eligibility and custody. */
export async function openClaudeBrokeredRun(request: ClaudeRunOptions) {
  const options = { ...request, owner: { ...request.owner }, workspace: { ...request.workspace } }
  const now = options.now ?? Date.now
  if (
    options.owner.provider !== 'claude-code' ||
    !samePersonalRun(options.owner, options.terminal.owner) ||
    options.workspace.trustedHome !== options.terminal.privateHome ||
    options.signal.aborted ||
    options.expiresAt <= now()
  )
    return undefined
  if (!(await options.providerApproved(options.owner))) return undefined
  if (!(await verifiedClaudeBinary(options.terminal, options.signal))) return undefined
  const grant = await claudeSubscriptionLogin(options.terminal, options.expiresAt, options.signal)
  if (!grant) return undefined
  let spent = false
  const tracker = new PersonalRunCleanup()
  let cleanup: Promise<boolean> | undefined
  const aborted = new AbortController()
  return {
    expiresAt: grant.expiresAt,
    async run(prompt: string, signal: AbortSignal, answer?: PersonalAnswer) {
      if (spent) return false
      spent = true
      const active = AbortSignal.any([signal, options.signal, aborted.signal])
      if (
        active.aborted ||
        now() >= options.expiresAt ||
        !(await options.providerApproved(options.owner))
      )
        return false
      if (active.aborted || now() >= options.expiresAt) return false
      return runBrokeredWorkspace(options, prompt, active, { tracker, ...(answer && { answer }) })
    },
    disconnect() {
      aborted.abort()
      cleanup ??= (async () => {
        await tracker.waitProvider()
        const loggedOut = (await grant.disconnect()) === 'logged-out'
        return loggedOut && tracker.confirmed
      })()
      return cleanup
    },
  }
}
