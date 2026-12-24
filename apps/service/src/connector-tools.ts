import {
  ConnectorGateway,
  gatewayWriteConnectors,
  type ConnectorGatewayOptions,
  type GatewayResult,
} from '@learnn/connectors'
import type { UncertainOperationView } from '@learnn/collaboration'
import type { ConnectorTools } from '@learnn/session'
import type { AppConfig, ConnectorDefinition, Logger, StoragePorts } from '@learnn/shared'

export type ConnectorKey = (ref: string) => string | undefined | Promise<string | undefined>

export interface ConnectorToolsWiring extends ConnectorTools {
  /** Verifies every enabled Connector in parallel; a failure is logged, never thrown. */
  enableAll(): Promise<void>
}

/** Marks the uncertain writes whose tool has no lookup, so `link` is not suggested for them. */
export function lookupMarker(connectors: readonly ConnectorDefinition[]) {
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

/** The Connector gateway over the stored definitions, read on every turn; channels stay the service's. */
export function connectorToolsFor(
  { channels }: Pick<AppConfig, 'channels'>,
  ports: Pick<StoragePorts, 'config' | 'connectors' | 'integrity'>,
  key: ConnectorKey,
  logger: Logger,
): ConnectorToolsWiring {
  const definitions = () => ports.config.listConnectors()
  const store: ConnectorGatewayOptions['config'] = {
    getBinding: async id => channels.find(c => c.channelId === id),
    getConnector: id => ports.config.getConnector(id),
    listConnectors: definitions,
    getChannelDefaults: id => ports.config.getChannelDefaults(id),
  }
  const gateway = new ConnectorGateway({
    config: store,
    state: ports.connectors.state,
    audit: ports.connectors.audit,
    ledger: ports.integrity,
    key,
    logger,
  })
  return {
    enabledFor: (id, selected) => gateway.enabledFor(id, selected),
    writesFor: (id, selected) => gateway.writesFor(id, selected),
    toolsFor: async caller => {
      const turn = collectUncertain(lookupMarker(await definitions()))
      return {
        tools: await gateway.toolsFor(caller.channelId, caller.connectors),
        run: async (name, input) => turn.note(await gateway.call(caller, name, input)),
        uncertain: turn.list,
      }
    },
    enableAll: async () => {
      const bound = channels.flatMap(c => c.connectors ?? [])
      const enabled = (await definitions()).filter(
        d => d.on !== false && (d.channels ? d.channels.length > 0 : bound.includes(d.id)),
      )
      await Promise.all(
        enabled.map(async ({ id: connector }) => {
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
