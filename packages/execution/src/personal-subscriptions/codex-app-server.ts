import { shareableAssistantText, type PersonalAnswer } from './assistant-answer.js'
import { PersonalRunCleanupError } from './workspace-teardown.js'
import type { RpcStdio } from '../docker-pi/docker-lifecycle.js'

export type CodexTurnStatus = 'completed' | 'failed' | 'interrupted'

interface TurnOptions {
  readonly model: string
  readonly prompt: string
  readonly version: string
}

type RecordValue = Record<string, unknown>
type State = {
  phase: 'initialize' | 'local' | 'workspace' | 'thread' | 'start' | 'turn'
  threadId?: string
  turnId?: string
  answer?: string
}

function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid record')
  return value as RecordValue
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Missing id')
  return value
}

function send(stdio: RpcStdio, request: RecordValue) {
  stdio.write(JSON.stringify(request))
}

function replyResult(response: RecordValue) {
  if ('error' in response || 'method' in response) throw new Error('Unexpected server request')
  return record(response['result'])
}

const workspaceSelection = { environmentId: 'workspace', cwd: '/workspace' }

function verifyRemoteThread(thread: RecordValue) {
  if (thread['modelProvider'] !== 'openai_chatgpt_plan' || thread['ephemeral'] !== true)
    throw new Error('Unexpected provider or persistence')
  const environments = thread['environments']
  if (!Array.isArray(environments) || environments.length !== 1)
    throw new Error('Unexpected environment count')
  const selected = record(environments[0])
  const roots = selected['runtimeWorkspaceRoots']
  if (
    selected['environmentId'] !== workspaceSelection.environmentId ||
    selected['cwd'] !== workspaceSelection.cwd ||
    !Array.isArray(roots) ||
    roots.length !== 1 ||
    roots[0] !== workspaceSelection.cwd
  )
    throw new Error('Unexpected execution environment')
}

function verifyLocalDisabled(response: RecordValue) {
  if (response['id'] !== 1 || 'method' in response || 'result' in response)
    throw new Error('Local environment was not refused')
  const error = record(response['error'])
  if (error['code'] !== -32600 || error['message'] !== 'unknown environment id `local`')
    throw new Error('Local environment refusal unconfirmed')
}

function beginRemoteThread(stdio: RpcStdio, options: TurnOptions, response: RecordValue) {
  if (response['id'] !== 2 || replyResult(response)['cwd'] !== 'file:///workspace')
    throw new Error('Unexpected workspace location')
  send(stdio, {
    id: 3,
    method: 'thread/start',
    params: {
      model: options.model,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      environments: [workspaceSelection],
    },
  })
}

function handleReply(stdio: RpcStdio, options: TurnOptions, state: State, response: RecordValue) {
  switch (state.phase) {
    case 'initialize':
      if (response['id'] !== 0) throw new Error('Unexpected reply')
      replyResult(response)
      send(stdio, { method: 'initialized', params: {} })
      send(stdio, { id: 1, method: 'environment/info', params: { environmentId: 'local' } })
      state.phase = 'local'
      return
    case 'local':
      verifyLocalDisabled(response)
      send(stdio, { id: 2, method: 'environment/info', params: { environmentId: 'workspace' } })
      state.phase = 'workspace'
      return
    case 'workspace':
      beginRemoteThread(stdio, options, response)
      state.phase = 'thread'
      return
    case 'thread': {
      if (response['id'] !== 3) throw new Error('Unexpected reply')
      const thread = record(replyResult(response)['thread'])
      verifyRemoteThread(thread)
      state.threadId = requiredId(thread['id'])
      send(stdio, {
        id: 4,
        method: 'turn/start',
        params: {
          threadId: state.threadId,
          input: [{ type: 'text', text: options.prompt }],
          sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
        },
      })
      state.phase = 'start'
      return
    }
    case 'start':
      if (response['id'] !== 4) throw new Error('Unexpected reply')
      state.turnId = requiredId(record(replyResult(response)['turn'])['id'])
      state.phase = 'turn'
      return
    case 'turn':
      throw new Error('Unexpected reply')
  }
}

function completedStatus(message: RecordValue, state: State): CodexTurnStatus | undefined {
  if (message['method'] !== 'turn/completed') return undefined
  const params = record(message['params'])
  const turn = record(params['turn'])
  if (
    state.phase !== 'turn' ||
    params['threadId'] !== state.threadId ||
    turn['id'] !== state.turnId
  )
    return 'failed'
  if (turn['status'] === 'completed' || turn['status'] === 'interrupted') return turn['status']
  return 'failed'
}

function captureAnswer(message: RecordValue, state: State) {
  if (message['method'] !== 'item/completed' || state.phase !== 'turn') return
  const params = record(message['params'])
  if (params['threadId'] !== state.threadId || params['turnId'] !== state.turnId) return
  const item = record(params['item'])
  if (item['type'] !== 'agentMessage') return
  const text = shareableAssistantText(item['text'])
  if (text !== undefined) state.answer = text
}
function notifyTurn(message: RecordValue, state: State, answer?: PersonalAnswer) {
  const terminal = completedStatus(message, state)
  if (terminal) {
    if (terminal === 'completed' && state.answer !== undefined) answer?.(state.answer)
    return terminal
  }
  captureAnswer(message, state)
  return undefined
}
async function driveTurn(
  stdio: RpcStdio,
  options: TurnOptions,
  signal: AbortSignal,
  answer?: PersonalAnswer,
): Promise<CodexTurnStatus> {
  if (signal.aborted) return 'interrupted'
  const state: State = { phase: 'initialize' }
  send(stdio, {
    id: 0,
    method: 'initialize',
    params: {
      clientInfo: { name: 'FooTag', title: 'FooTag', version: options.version },
      capabilities: { experimentalApi: true },
    },
  })
  for await (const line of stdio.lines) {
    if (signal.aborted) return 'interrupted'
    if (line.length > 1024 * 1024) return 'failed'
    const message = record(JSON.parse(line))
    if ('id' in message) handleReply(stdio, options, state, message)
    else {
      const terminal = notifyTurn(message, state, answer)
      if (terminal) return terminal
    }
  }
  return signal.aborted ? 'interrupted' : 'failed'
}

/**
 * The minimal official app-server handshake, for a trusted, separately reviewed private process.
 * It never launches a CLI, forwards output or grants a server request. The externalSandbox policy
 * applies ONLY after confirming a single remote workspace; its caller must independently verify the
 * remote Docker boundary before starting this private app-server. This adapter is not registered in
 * production; protocol unit tests use a synthetic transport.
 */
export async function runPrivateCodexTurn(
  stdio: RpcStdio,
  options: TurnOptions,
  signal: AbortSignal,
  answer?: PersonalAnswer,
): Promise<CodexTurnStatus> {
  let closed: boolean | undefined
  const close = () => {
    if (closed !== undefined) return
    try {
      stdio.close()
      closed = true
    } catch {
      closed = false
    }
  }
  signal.addEventListener('abort', close, { once: true })
  let status: CodexTurnStatus = 'failed'
  try {
    status = await driveTurn(stdio, options, signal, answer)
  } catch {
    // Do not forward private diagnostics or protocol material.
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
  if (!closed) throw new PersonalRunCleanupError()
  return status
}
