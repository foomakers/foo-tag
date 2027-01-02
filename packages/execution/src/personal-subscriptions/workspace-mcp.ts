import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { RpcStdio } from '../docker-pi/docker-lifecycle.js'
import {
  personalWorkspaceMcpTool,
  type PersonalRunOwner,
  type PersonalWorkspaceBroker,
} from './workspace-broker.js'

const maxLine = 1024 * 1024
const serverName = 'footag_broker'
const toolName = 'workspace_exec'
export const claudeWorkspaceToolName = `mcp__${serverName}__${toolName}`

type Json = Record<string, unknown>
function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined
}

async function toolResult(params: Json | undefined, execute: (input: unknown) => Promise<unknown>) {
  if (
    params?.['name'] !== toolName ||
    Object.keys(params).some(key => !['name', 'arguments', '_meta'].includes(key)) ||
    (Object.hasOwn(params, '_meta') && !object(params['_meta']))
  )
    throw new Error('Tool refused')
  const result = await execute(params['arguments'])
  return result === undefined
    ? { isError: true, content: [{ type: 'text', text: 'Workspace call refused' }] }
    : { content: [{ type: 'text', text: JSON.stringify(result) }] }
}

async function rpcResult(request: Json, execute: (input: unknown) => Promise<unknown>) {
  const params = object(request['params'])
  switch (request['method']) {
    case 'initialize':
      if (typeof params?.['protocolVersion'] !== 'string') throw new Error('Invalid initialization')
      return {
        protocolVersion: params['protocolVersion'],
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: '1' },
      }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: [personalWorkspaceMcpTool()] }
    case 'tools/call':
      return toolResult(params, execute)
    default:
      throw new Error('Request refused')
  }
}

async function handleLine(
  socket: Socket,
  line: string,
  execute: (input: unknown) => Promise<unknown>,
) {
  let id: string | number | null = null
  try {
    const request = object(JSON.parse(line))
    if (!request || request['jsonrpc'] !== '2.0') throw new Error('Invalid request')
    if (!Object.hasOwn(request, 'id')) return
    const incoming = request['id']
    if (typeof incoming !== 'number' && typeof incoming !== 'string') throw new Error('Invalid id')
    id = incoming
    socket.write(
      JSON.stringify({ jsonrpc: '2.0', id, result: await rpcResult(request, execute) }) + '\n',
    )
  } catch {
    socket.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'Workspace request refused' },
      }) + '\n',
    )
  }
}

function validCapability(line: string, token: string) {
  const a = Buffer.from(line)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

const relaySource = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const socket = net.createConnection(process.argv[1]);
socket.once('connect', () => {
  socket.write(fs.readFileSync(process.argv[2], 'utf8') + '\n');
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.once('error', () => { process.exitCode = 1; process.stdin.destroy(); });
socket.once('close', () => process.stdin.destroy());
`

type SocketHandler = (socket: Socket, lines: AsyncIterator<string>) => Promise<void>

async function serveConnection(
  socket: Socket,
  token: string,
  claimant: () => boolean,
  handle: SocketHandler,
) {
  const lines = createInterface({ input: socket, crlfDelay: Infinity })
  try {
    const iterator = lines[Symbol.asyncIterator]()
    const first = await iterator.next()
    if (
      first.done ||
      first.value.length > 128 ||
      !validCapability(first.value, token) ||
      !claimant()
    )
      return
    await handle(socket, iterator)
  } catch {
    // Never expose socket or diagnostic material to chat.
  } finally {
    lines.close()
    socket.destroy()
  }
}

async function serveMcp(
  socket: Socket,
  lines: AsyncIterator<string>,
  execute: (input: unknown) => Promise<unknown>,
) {
  while (true) {
    const line = await lines.next()
    if (line.done || line.value.length > maxLine) return
    await handleLine(socket, line.value, execute)
  }
}

async function pipeExecServer(socket: Socket, lines: AsyncIterator<string>, workspace: RpcStdio) {
  const incoming = async () => {
    while (true) {
      const line = await lines.next()
      if (line.done || line.value.length > maxLine) return
      workspace.write(line.value)
    }
  }
  const outgoing = async () => {
    for await (const line of workspace.lines) {
      if (line.length > maxLine || socket.destroyed) return
      if (!socket.write(line + '\n')) await once(socket, 'drain')
    }
  }
  await Promise.race([incoming(), outgoing()])
}

async function privateDirectory(trustedHome: string, signal: AbortSignal) {
  const canonical = await realpath(trustedHome)
  const info = await stat(canonical)
  if (
    signal.aborted ||
    canonical !== trustedHome ||
    !info.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid !== undefined && info.uid !== process.getuid())
  )
    throw new Error('Private provider home refused')
  return mkdtemp(join(canonical, 'mcp-'))
}

function relayArgs(dir: string, socketPath: string, capabilityPath: string, relayNode: string) {
  return [
    '-i',
    'PATH=/usr/local/bin:/usr/bin:/bin',
    'HOME=' + dir,
    relayNode,
    '-e',
    relaySource,
    socketPath,
    capabilityPath,
  ]
}

function scopedServer(dir: string, token: string, handle: SocketHandler, signal: AbortSignal) {
  const sockets = new Set<Socket>()
  let claimed = false
  const claim = () => {
    if (claimed || signal.aborted) return false
    claimed = true
    return true
  }
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    void serveConnection(socket, token, claim, handle)
  })
  let cleanup: Promise<void> | undefined
  const close = () => {
    cleanup ??= (async () => {
      signal.removeEventListener('abort', onAbort)
      for (const socket of sockets) socket.destroy()
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    })()
    return cleanup
  }
  const onAbort = () => {
    void close().catch(() => undefined)
  }
  return { server, close, onAbort }
}

async function createPrivateRelay(
  trustedHome: string,
  handle: SocketHandler,
  signal: AbortSignal,
  relayNode: string,
) {
  if (relayNode !== process.execPath && relayNode !== '/usr/local/bin/node')
    throw Error('Private relay executable refused')
  const dir = await privateDirectory(trustedHome, signal)
  const socketPath = join(dir, 'broker.sock')
  const capabilityPath = join(dir, 'capability')
  const token = randomBytes(32).toString('hex')
  const { server, close, onAbort } = scopedServer(dir, token, handle, signal)
  try {
    await writeFile(capabilityPath, token, { mode: 0o600, flag: 'wx' })
    server.listen(socketPath)
    await once(server, 'listening')
    await chmod(socketPath, 0o600)
    server.on('error', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) throw new Error('Run cancelled')
    return {
      command: '/usr/bin/env',
      args: relayArgs(dir, socketPath, capabilityPath, relayNode),
      close,
    }
  } catch {
    await close()
    throw new Error('Private workspace relay unavailable')
  }
}

/** Run-scoped, single-connection MCP relay. Credentialed CLI receives no repository-controlled MCP config. */
export async function createPrivateWorkspaceMcp(
  trustedHome: string,
  owner: PersonalRunOwner,
  broker: PersonalWorkspaceBroker,
  options: AbortSignal | { signal: AbortSignal; relayNode?: string },
) {
  const { signal, relayNode = process.execPath } =
    'signal' in options ? options : { signal: options }
  const relay = await createPrivateRelay(
    trustedHome,
    (socket, lines) => serveMcp(socket, lines, input => broker.execute(owner, input)),
    signal,
    relayNode,
  )
  return {
    config: JSON.stringify({
      mcpServers: { [serverName]: { command: relay.command, args: relay.args } },
    }),
    close: relay.close,
  }
}

/** Raw exec-server JSON-RPC is relayed only over this run's verified Docker stdio. No Docker socket is shared. */
export async function createPrivateExecServerRelay(
  trustedHome: string,
  workspace: RpcStdio,
  signal: AbortSignal,
  relayNode = process.execPath,
) {
  const relay = await createPrivateRelay(
    trustedHome,
    (socket, lines) => pipeExecServer(socket, lines, workspace),
    signal,
    relayNode,
  )
  const configPath = join(trustedHome, 'environments.toml')
  let written = false
  try {
    const config =
      [
        'default = "workspace"',
        'include_local = false',
        '[[environments]]',
        'id = "workspace"',
        'program = ' + JSON.stringify(relay.command),
        'args = ' + JSON.stringify(relay.args),
      ].join('\n') + '\n'
    await writeFile(configPath, config, { mode: 0o600, flag: 'wx' })
    written = true
    return {
      close: async () => {
        await relay.close()
        if (written) {
          await rm(configPath)
          written = false
        }
      },
    }
  } catch {
    await relay.close()
    throw new Error('Private exec-server configuration refused')
  }
}
