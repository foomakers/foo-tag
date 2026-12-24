import { ConnectorGateway } from '@learnn/connectors'
import type { ConnectorTools } from '@learnn/session'
import type { AppConfig, ConfigStore, Logger, StoragePorts } from '@learnn/shared'

export type ConnectorKey = (ref: string) => string | undefined

export interface ConnectorToolsWiring extends ConnectorTools {
  /** Verifies every enabled Connector in parallel; a failure is logged, never thrown. */
  enableAll(): Promise<void>
}

/** The Connector gateway over the configured definitions; undefined when no channel enables one. */
export function connectorToolsFor(
  config: AppConfig,
  ports: Pick<StoragePorts, 'connectors' | 'config'>,
  key: ConnectorKey,
  logger: Logger,
): ConnectorToolsWiring | undefined {
  const enabled = [...new Set(config.channels.flatMap(c => c.connectors ?? []))]
  if (enabled.length === 0) return undefined
  const store = {
    getBinding: async id => config.channels.find(c => c.channelId === id),
    getConnector: async id => config.connectors?.find(c => c.id === id),
    getChannelDefaults: id => ports.config.getChannelDefaults(id),
  } as Pick<ConfigStore, 'getBinding' | 'getConnector' | 'getChannelDefaults'>
  const gateway = new ConnectorGateway({
    config: store,
    state: ports.connectors.state,
    audit: ports.connectors.audit,
    key,
    logger,
  })
  return {
    enabledFor: id => gateway.enabledFor(id),
    toolsFor: async caller => ({
      tools: await gateway.toolsFor(caller.channelId),
      run: (name, input) => gateway.call(caller, name, input),
    }),
    enableAll: async () => {
      await Promise.all(
        enabled.map(async connector => {
          const result = await gateway.enable(connector).catch(error => ({
            ok: false as const,
            reason: error instanceof Error ? error.message : 'failed',
          }))
          if (result.ok) logger.info({ connector }, 'connector enabled')
          else logger.warn({ connector, reason: result.reason }, 'connector not enabled')
        }),
      )
    },
  }
}
