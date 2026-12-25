import {
  gatewayWriteConnectors,
  HttpMcpClient,
  writeConnectorsFromEnv,
  type WriteConnector,
} from '@learnn/connectors'
import { connectorDefinitionsFromEnv, type ConnectorDefinition } from '@learnn/shared'

type Fetch = Parameters<typeof writeConnectorsFromEnv>[1]

/** Write connectors by operation type: Connector (MCP) writes first, then GitHub and Slack. Parsed on first use. */
export function operationConnectors(
  env: NodeJS.ProcessEnv,
  fetch: Fetch,
  definitions?: readonly ConnectorDefinition[],
): (type: string) => WriteConnector | undefined {
  const rest = writeConnectorsFromEnv(env, fetch)
  let gateway: ReturnType<typeof gatewayWriteConnectors> | undefined
  return type => {
    gateway ??= gatewayWriteConnectors(
      definitions ?? connectorDefinitionsFromEnv(env),
      ref => env[ref],
      new HttpMcpClient({ fetch }),
    )
    return gateway(type) ?? rest(type)
  }
}
