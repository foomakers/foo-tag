import { lookup } from 'node:dns/promises'
import { connect, type Socket } from 'node:net'
import type { EgressDenialReason, EgressDenials, Logger, NetworkRules } from '@learnn/shared'
import { openSocketLease } from '../model-proxy/server.js'
import { decideEgress } from './policy.js'
import { listenEgressSocket, type EgressHandlers, type EgressTarget } from './server.js'

export const egressSocketPath = '/run/egress-proxy.sock'

interface EgressProxyDeps {
  readonly socketRoot: string
  readonly denials: Pick<EgressDenials, 'append'>
  readonly logger: Pick<Logger, 'warn' | 'error'>
  readonly resolve?: (name: string) => Promise<string[]>
  readonly dial?: EgressHandlers['dial']
}

const lookupAll = async (name: string) =>
  (await lookup(name, { all: true })).map(({ address }) => address)

async function record(
  { logger, denials }: EgressProxyDeps,
  runId: string,
  { host, port }: EgressTarget,
  reason: EgressDenialReason,
) {
  logger.warn({ event: 'sandbox.egress.denied', runId, host, port, reason }, 'egress denied')
  try {
    await denials.append({ run: runId, host, port, reason, timestamp: Date.now() })
  } catch (err) {
    logger.error({ event: 'sandbox.egress.denial.failed', runId, err }, 'egress denial not stored')
  }
}

export function createEgressProxy(deps: EgressProxyDeps) {
  const {
    socketRoot,
    resolve = lookupAll,
    dial = (host: string, port: number) => connect({ host, port }),
  } = deps
  return {
    /** The container keeps its mount and initial rules. Only an active run can use it. */
    async open(network: NetworkRules) {
      const clients = new Set<Socket>()
      const disconnect = () => {
        for (const client of clients) client.destroy()
      }
      let run: string | undefined
      let closed = false
      const admit = async (target: EgressTarget) => {
        const runId = run
        if (!runId) return undefined
        const decision = await decideEgress(network, target, resolve)
        if ('address' in decision) return decision.address
        await record(deps, runId, target, decision.refused)
        return undefined
      }
      const socket = await openSocketLease(socketRoot, 'egress-', path =>
        listenEgressSocket(path, { admit, dial }, clients),
      )
      return {
        socket: { hostPath: socket.hostPath, containerPath: egressSocketPath },
        async close(keepSocket = false) {
          run = undefined
          disconnect()
          if (keepSocket) return
          closed = true
          await socket.close()
        },
        activate(job: string) {
          if (closed || run) throw new Error('egress lease already activated or closed')
          disconnect()
          run = `run-${job}`
        },
      }
    },
  }
}

export type RunEgressProxy = ReturnType<typeof createEgressProxy>
export type EgressLease = Awaited<ReturnType<RunEgressProxy['open']>>
