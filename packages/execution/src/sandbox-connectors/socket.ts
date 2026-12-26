import { randomBytes } from 'node:crypto'
import { issueCapability } from '../model-proxy/capability.js'
import { socketChannels, type ProxySocket } from '../model-proxy/server.js'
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

export function createConnectorProxy({
  socketRoot,
  ttlMs,
  connectors,
}: {
  socketRoot: string
  ttlMs: number
  connectors?: ConnectorsFor
}) {
  const channelFor = socketChannels(socketRoot, 'conn-', connectorSocketPath)
  return {
    async open(requester?: RunRequester, socket?: ProxySocket) {
      const served = requester && connectors ? connectors(requester) : NONE
      const channel = await channelFor(socket)
      const token = randomBytes(32).toString('hex')
      let used = false
      return {
        token,
        uncertain: () => served.uncertain(),
        socket: channel.socket,
        close(keepSocket = false) {
          used = true
          return channel.close(keepSocket)
        },
        activate(job: string) {
          if (used) throw new Error('connector lease already activated or closed')
          used = true
          const context = { job, run: `run-${job}`, generation: 1 }
          const cap = issueCapability(context, Date.now() + ttlMs, token)
          channel.serve(async req =>
            cap.validate(req.token, context, Date.now())
              ? answer(served, context.run, req.body)
              : new Response(null, { status: 403 }),
          )
        },
      }
    },
  }
}

export type RunConnectorProxy = ReturnType<typeof createConnectorProxy>
export type ConnectorLease = Awaited<ReturnType<RunConnectorProxy['open']>>
