import type { ConnectorGateway, GatewayResult, GatewayTool } from '@learnn/connectors'
import type { Logger, UncertainOperation, UncertainWrite } from '@learnn/shared'
import type { RunRequester } from '../sandbox-provider.js'

/** The Connectors of one run's thread, reached from a sandbox; no key crosses it. */
export interface SandboxConnectors {
  tools(): Promise<readonly GatewayTool[]>
  call(runId: string, name: string, input: unknown): Promise<{ ok: boolean; content: string }>
  /** The run's writes with an unknown outcome, once its calls have ended. */
  uncertain(): Promise<readonly UncertainWrite[]>
}

/** One run's Connectors; `uncertain` is what its earlier invocations left. */
export type ConnectorsFor = (
  requester: RunRequester,
  uncertain?: readonly UncertainWrite[],
) => SandboxConnectors

export interface SandboxConnectorsDeps {
  gateway: Pick<ConnectorGateway, 'toolsFor' | 'call'>
  /** The thread's own selection, asked on every use so a change applies to a running job. */
  selected: (thread: RunRequester) => Promise<readonly string[] | undefined>
  logger: Pick<Logger, 'error'>
  /** Adds what the thread is told about an uncertain write. Must not reject. */
  mark?: (write: UncertainOperation) => Promise<UncertainWrite>
}

export function sandboxConnectors({
  gateway,
  selected,
  logger,
  mark = async write => write,
}: SandboxConnectorsDeps): ConnectorsFor {
  return (requester, earlier = []) => {
    const uncertain = new Map(earlier.map(write => [write.id, write]))
    const pending = new Set<Promise<unknown>>()
    const note = async ({ operation }: GatewayResult) => {
      if (!operation) return
      const { id, type, keyed, state } = operation
      if (state === 'uncertain') uncertain.set(id, await mark({ id, type, keyed }))
      else uncertain.delete(id)
    }
    const call: SandboxConnectors['call'] = async (runId, name, input) => {
      const { channelId, threadTs, userId } = requester
      try {
        const connectors = await selected(requester)
        const caller = { channelId, threadTs, userId, turnId: runId, connectors }
        const result = await gateway.call(caller, name, input)
        await note(result)
        return { ok: result.ok, content: result.content || '(no content)' }
      } catch (err) {
        // A store failure answers the agent: the run continues.
        logger.error({ tool: name, err }, 'sandbox connector call failed')
        return { ok: false, content: 'the connector call failed' }
      }
    }
    return {
      tools: async () => gateway.toolsFor(requester.channelId, await selected(requester)),
      call: (...args) => {
        const answer = call(...args)
        pending.add(answer)
        return answer.finally(() => pending.delete(answer))
      },
      uncertain: async () => {
        // A stop can end the run while a write is still in flight.
        await Promise.all(pending)
        return [...uncertain.values()]
      },
    }
  }
}
