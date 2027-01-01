import type { PersonalAnswer } from './assistant-answer.js'
import type { RpcStdio } from '../docker-pi/docker-lifecycle.js'
import { runPrivateCodexTurn, type CodexTurnStatus } from './codex-app-server.js'
import type { codexLoopbackSignIn } from './codex-loopback.js'
import { PersonalRunCleanup } from './workspace-teardown.js'
import { runPersonalWorkspace } from './workspace.js'
import { samePersonalRun, type PersonalRunOwner } from './workspace-broker.js'
import { createPrivateExecServerRelay } from './workspace-mcp.js'

export const pinnedCodexVersion = 'codex-cli 0.180.0'
type CodexGrant = NonNullable<Awaited<ReturnType<typeof codexLoopbackSignIn>>>

export interface PrivateCodexProcess extends RpcStdio {
  wait(): Promise<number>
  terminate(): Promise<void>
}

export interface BrokeredCodexHost {
  readonly owner: PersonalRunOwner
  readonly privateHome: string
  readonly relayNode?: string
  version(signal: AbortSignal): Promise<string>
  /** Official member-owned SIWC sign-in, on the approved host; no account/token mediation by chat. */
  signIn(owner: PersonalRunOwner, signal: AbortSignal): Promise<CodexGrant | undefined>
  /** Launch a clean dedicated app-server with only the given bearer credential and private HOME. */
  launch(
    args: readonly string[],
    env: Readonly<{ ACCESS_TOKEN: string }>,
    signal: AbortSignal,
  ): Promise<PrivateCodexProcess>
  dispose(): Promise<void>
}

interface CodexRunOptions {
  readonly owner: PersonalRunOwner
  readonly host: BrokeredCodexHost
  readonly lifecycle: Parameters<typeof runPersonalWorkspace>[0]
  readonly workspace: Omit<Parameters<typeof runPersonalWorkspace>[1], 'command'>
  readonly model: string
  readonly version: string
  readonly signal: AbortSignal
  readonly providerApproved: (owner: PersonalRunOwner) => Promise<boolean>
  readonly now?: () => number
}

const execWorker = String.raw`
const { spawn, spawnSync } = require('node:child_process');
const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', CODEX_HOME: '/tmp/.codex' };
const version = spawnSync('/usr/local/bin/codex', ['--version'], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
if (version.status !== 0 || version.stdout.trim() !== 'codex-cli 0.180.0') process.exit(1);
const child = spawn('/usr/local/bin/codex', ['exec-server', '--listen', 'stdio'], { cwd: '/workspace', env, shell: false, stdio: ['inherit', 'inherit', 'ignore'] });
child.on('error', () => { process.exitCode = 1; });
child.on('close', code => { process.exitCode = code ?? 1; });
process.on('SIGTERM', () => child.kill('SIGTERM'));
`

export function personalCodexExecCommand(): readonly string[] {
  return ['node', '-e', execWorker]
}

async function runPrivateProcess(
  process: PrivateCodexProcess,
  options: { model: string; version: string; prompt: string },
  signal: AbortSignal,
  answer?: PersonalAnswer,
) {
  let stopping: Promise<void> | undefined
  const stop = () => (stopping ??= process.terminate())
  const abort = () => {
    void stop().catch(() => undefined)
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await runPrivateCodexTurn(process, options, signal, answer)
    return result === 'completed' && (await process.wait()) === 0 && !signal.aborted
  } finally {
    signal.removeEventListener('abort', abort)
    await stop()
  }
}

async function runBrokeredWorkspace(
  options: CodexRunOptions,
  prompt: string,
  launch: {
    args: readonly string[]
    env: Readonly<{ ACCESS_TOKEN: string }>
    tracker: PersonalRunCleanup
    answer?: PersonalAnswer
  },
  signal: AbortSignal,
): Promise<CodexTurnStatus> {
  const result = await launch.tracker.trackWorkspace(
    runPersonalWorkspace(
      options.lifecycle,
      { ...options.workspace, command: personalCodexExecCommand() },
      signal,
      (stdio, active) =>
        launch.tracker.trackProvider(
          (async () => {
            const relay = await createPrivateExecServerRelay(
              options.workspace.trustedHome,
              stdio,
              active,
              options.host.relayNode,
            )
            try {
              if (active.aborted) return false
              return await runPrivateProcess(
                await options.host.launch(launch.args, launch.env, active),
                { model: options.model, version: options.version, prompt },
                active,
                launch.answer,
              )
            } finally {
              await relay.close()
            }
          })(),
        ),
    ),
  )
  return signal.aborted ? 'interrupted' : result ? 'completed' : 'failed'
}

async function disconnectPrivateHost(host: BrokeredCodexHost, grant?: CodexGrant) {
  let revoked = false
  try {
    revoked = !grant || (await grant.disconnect()) === 'revoked'
  } catch {
    /* still destroy home */
  }
  try {
    await host.dispose()
    return revoked
  } catch {
    return false
  }
}

async function signInApprovedHost(options: CodexRunOptions) {
  let grant: CodexGrant | undefined
  try {
    if (
      (await options.host.version(options.signal)) === pinnedCodexVersion &&
      !options.signal.aborted
    )
      grant = await options.host.signIn(options.owner, options.signal)
  } catch {
    await disconnectPrivateHost(options.host)
    throw new Error('Private Codex sign-in failed; confirm account cleanup')
  }
  if (!grant || options.signal.aborted) {
    if (!(await disconnectPrivateHost(options.host, grant)))
      throw new Error('Private host cleanup unconfirmed')
    return undefined
  }
  return grant
}

async function settleProvider(
  host: BrokeredCodexHost,
  grant: CodexGrant,
  tracker: PersonalRunCleanup,
) {
  const revocation = Promise.resolve()
    .then(() => grant.disconnect())
    .then(
      result => result === 'revoked',
      () => false,
    )
  await tracker.waitProvider()
  const revoked = await revocation
  const disposed = await disconnectPrivateHost(host)
  return revoked && disposed && tracker.confirmed
}

/** Disabled candidate. Eligibility and verified per-member credential custody must precede driver registration. */
export async function openCodexBrokeredRun(request: CodexRunOptions) {
  const options = { ...request, owner: { ...request.owner }, workspace: { ...request.workspace } }
  const now = options.now ?? Date.now
  if (
    options.owner.provider !== 'codex' ||
    !samePersonalRun(options.owner, options.host.owner) ||
    options.workspace.trustedHome !== options.host.privateHome ||
    options.signal.aborted ||
    !(await options.providerApproved(options.owner))
  )
    return undefined
  const grant = await signInApprovedHost(options)
  if (!grant) return undefined
  const aborted = new AbortController()
  const tracker = new PersonalRunCleanup()
  let spent = false
  let cleanup: Promise<boolean> | undefined
  return {
    expiresAt: grant.expiresAt,
    async run(prompt: string, signal: AbortSignal, answer?: PersonalAnswer) {
      if (spent) return false
      spent = true
      const active = AbortSignal.any([signal, options.signal, aborted.signal])
      if (
        active.aborted ||
        now() >= grant.expiresAt ||
        !(await options.providerApproved(options.owner))
      )
        return false
      if (active.aborted) return false
      return grant.start(
        (args, env, lifetime) =>
          runBrokeredWorkspace(
            options,
            prompt,
            { args, env, tracker, ...(answer && { answer }) },
            lifetime,
          ),
        active,
      )
    },
    disconnect() {
      aborted.abort()
      cleanup ??= settleProvider(options.host, grant, tracker)
      return cleanup
    },
  }
}
