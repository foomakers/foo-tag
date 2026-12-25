import { lookup } from 'node:dns/promises'
import { connect } from 'node:net'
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

export function createEgressProxy({
  socketRoot,
  denials,
  logger,
  resolve = lookupAll,
  dial = (host, port) => connect({ host, port }),
}: EgressProxyDeps) {
  async function record(runId: string, { host, port }: EgressTarget, reason: EgressDenialReason) {
    logger.warn({ event: 'sandbox.egress.denied', runId, host, port, reason }, 'egress denied')
    try {
      await denials.append({ run: runId, host, port, reason, timestamp: Date.now() })
    } catch (err) {
      logger.error(
        { event: 'sandbox.egress.denial.failed', runId, err },
        'egress denial not stored',
      )
    }
  }

  return {
    /** The socket is the job's identity: it serves one run, under the rules it was opened with. */
    async open(network: NetworkRules) {
      let run: string | undefined
      let closed = false
      const admit = async (target: EgressTarget) => {
        const runId = run
        if (!runId) return undefined
        const decision = await decideEgress(network, target, resolve)
        if ('address' in decision) return decision.address
        await record(runId, target, decision.refused)
        return undefined
      }
      const socket = await openSocketLease(socketRoot, 'egress-', path =>
        listenEgressSocket(path, { admit, dial }),
      )
      return {
        socket: { hostPath: socket.hostPath, containerPath: egressSocketPath },
        close() {
          closed = true
          run = undefined
          return socket.close()
        },
        activate(job: string) {
          if (closed || run) throw new Error('egress lease already activated or closed')
          run = `run-${job}`
        },
      }
    },
  }
}

export type RunEgressProxy = ReturnType<typeof createEgressProxy>
export type EgressLease = Awaited<ReturnType<RunEgressProxy['open']>>
