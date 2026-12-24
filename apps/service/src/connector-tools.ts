import { ConnectorGateway, gatewayWriteConnectors, type GatewayResult } from '@learnn/connectors'
import type { UncertainOperationView } from '@learnn/collaboration'
import type { ConnectorTools } from '@learnn/session'
import type { AppConfig, ConfigStore, Logger, StoragePorts } from '@learnn/shared'

export type ConnectorKey = (ref: string) => string | undefined

export interface ConnectorToolsWiring extends ConnectorTools {
  /** Verifies every enabled Connector in parallel; a failure is logged, never thrown. */
  enableAll(): Promise<void>
}

/** Marks the uncertain writes whose tool has no lookup, so `link` is not suggested for them. */
export function lookupMarker({ connectors = [] }: Pick<AppConfig, 'connectors'>) {
  const connectorOf = gatewayWriteConnectors(connectors, () => undefined)
  return ({ id, type, keyed }: UncertainOperationView): UncertainOperationView => ({
    id,
    type,
    keyed,
    unverifiable: connectorOf(type)?.unverifiable === true,
  })
}

/** Operations of one turn that ended `uncertain`; a later settle (an idempotent retry) removes one. */
function collectUncertain(mark: ReturnType<typeof lookupMarker>) {
  const found = new Map<number, UncertainOperationView>()
  return {
    note(result: GatewayResult): GatewayResult {
      const { operation } = result
      if (operation?.state === 'uncertain') found.set(operation.id, mark(operation))
      else if (operation) found.delete(operation.id)
      return result
    },
    list: () => [...found.values()],
  }
}

/** The Connector gateway over the configured definitions; undefined when no channel enables one. */
export function connectorToolsFor(
  config: AppConfig,
  ports: Pick<StoragePorts, 'connectors' | 'config' | 'integrity'>,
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
    ledger: ports.integrity,
    key,
    logger,
  })
  const mark = lookupMarker(config)
  return {
    enabledFor: (id, selected) => gateway.enabledFor(id, selected),
    writesFor: (id, selected) => gateway.writesFor(id, selected),
    toolsFor: async caller => {
      const turn = collectUncertain(mark)
      return {
        tools: await gateway.toolsFor(caller.channelId, caller.connectors),
        run: async (name, input) => turn.note(await gateway.call(caller, name, input)),
        uncertain: turn.list,
      }
    },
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
