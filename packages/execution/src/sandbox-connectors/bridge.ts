import type { ConnectorGateway, GatewayTool } from '@learnn/connectors'
import type { Logger } from '@learnn/shared'
import type { RunRequester } from '../sandbox-provider.js'

/** The Connectors of one run's thread, reached from a sandbox; no key crosses it. */
export interface SandboxConnectors {
  tools(): Promise<readonly GatewayTool[]>
  call(runId: string, name: string, input: unknown): Promise<{ ok: boolean; content: string }>
}

export type ConnectorsFor = (requester: RunRequester) => SandboxConnectors

export interface SandboxConnectorsDeps {
  gateway: Pick<ConnectorGateway, 'toolsFor' | 'call'>
  /** The thread's own selection, asked on every use so a change applies to a running job. */
  selected: (thread: RunRequester) => Promise<readonly string[] | undefined>
  logger: Pick<Logger, 'error'>
}

export function sandboxConnectors({
  gateway,
  selected,
  logger,
}: SandboxConnectorsDeps): ConnectorsFor {
  return requester => ({
    tools: async () => gateway.toolsFor(requester.channelId, await selected(requester)),
    call: async (runId, name, input) => {
      const { channelId, threadTs, userId } = requester
      try {
        const connectors = await selected(requester)
        const caller = { channelId, threadTs, userId, turnId: runId, connectors }
        const { ok, content } = await gateway.call(caller, name, input)
        return { ok, content: content || '(no content)' }
      } catch (err) {
        // A store failure answers the agent: the run continues.
        logger.error({ tool: name, err }, 'sandbox connector call failed')
        return { ok: false, content: 'the connector call failed' }
      }
    },
  })
}
