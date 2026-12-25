import { randomBytes } from 'node:crypto'
import { issueCapability } from '../model-proxy/capability.js'
import { listenModelSocket, openSocketLease, type ModelRequest } from '../model-proxy/server.js'
import type { RunRequester } from '../sandbox-provider.js'
import type { ConnectorsFor, SandboxConnectors } from './bridge.js'

export const connectorSocketPath = '/run/credential-proxy.sock'

/** A run without a requester, or a service without Connectors. */
const NONE: SandboxConnectors = {
  tools: async () => [],
  call: async (_, name) => ({ ok: false, content: `tool ${name} is not available` }),
  uncertain: async () => [],
}

const failure = (code: number, message: string) => ({ error: { code, message } })

interface Rpc {
  id?: unknown
  method?: unknown
  params?: { name?: unknown; input?: unknown }
}

async function invoke(connectors: SandboxConnectors, runId: string, { method, params }: Rpc) {
  if (typeof method !== 'string') return failure(-32600, 'invalid request')
  if (method === 'list') return { result: { tools: await connectors.tools() } }
  if (method !== 'call') return failure(-32601, 'method not found')
  if (typeof params?.name !== 'string') return failure(-32602, 'invalid params')
  return { result: await connectors.call(runId, params.name, params.input) }
}

async function answer(connectors: SandboxConnectors, runId: string, body: unknown) {
  const rpc: Rpc = typeof body === 'object' && body !== null ? body : {}
  // The sandbox gets no detail of an internal failure.
  const reply = await invoke(connectors, runId, rpc).catch(() => failure(-32603, 'internal error'))
  return Response.json({ jsonrpc: '2.0', id: rpc.id ?? null, ...reply })
}

async function openConnectorLease(
  socketRoot: string,
  ttlMs: number,
  connectors: SandboxConnectors,
) {
  const token = randomBytes(32).toString('hex')
  let admit: ((req: ModelRequest) => string | undefined) | undefined
  let closed = false
  const socket = await openSocketLease(socketRoot, 'conn-', path =>
    listenModelSocket(path, async req => {
      const runId = admit?.(req)
      return runId ? answer(connectors, runId, req.body) : new Response(null, { status: 403 })
    }),
  )
  return {
    token,
    uncertain: () => connectors.uncertain(),
    socket: { hostPath: socket.hostPath, containerPath: connectorSocketPath },
    close() {
      closed = true
      admit = undefined
      return socket.close()
    },
    activate(job: string) {
      if (closed || admit) throw new Error('connector lease already activated or closed')
      const context = { job, run: `run-${job}`, generation: 1 }
      const cap = issueCapability(context, Date.now() + ttlMs, token)
      admit = req => (cap.validate(req.token, context, Date.now()) ? context.run : undefined)
    },
  }
}

export function createConnectorProxy({
  socketRoot,
  ttlMs,
  connectors,
}: {
  socketRoot: string
  ttlMs: number
  connectors?: ConnectorsFor
}) {
  return {
    async open(requester?: RunRequester) {
      const served = requester && connectors ? connectors(requester) : NONE
      return openConnectorLease(socketRoot, ttlMs, served)
    },
  }
}

export type RunConnectorProxy = ReturnType<typeof createConnectorProxy>
export type ConnectorLease = Awaited<ReturnType<RunConnectorProxy['open']>>
