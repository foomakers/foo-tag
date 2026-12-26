import {
  ConnectorGateway,
  gatewayWriteConnectors,
  type ConnectorGatewayOptions,
  type GatewayResult,
} from '@learnn/connectors'
import { sandboxConnectors, type ConnectorsFor } from '@learnn/execution'
import type { UncertainOperationView } from '@learnn/collaboration'
import type { ConnectorTools } from '@learnn/session'
import type {
  AppConfig,
  ConnectorDefinition,
  Logger,
  StoragePorts,
  ThreadKey,
} from '@learnn/shared'

export type ConnectorKey = (ref: string) => string | undefined | Promise<string | undefined>

export interface ConnectorToolsWiring extends ConnectorTools {
  /** Verifies every enabled Connector in parallel; a failure is logged, never thrown. */
  enableAll(): Promise<void>
  /** The same gateway, for the tools of a sandbox run. */
  sandbox: ConnectorsFor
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

/** The thread's own Connector selection, as the chat reads it. */
const selectionOf =
  ({ collaboration }: Pick<StoragePorts, 'collaboration'>) =>
  async (thread: ThreadKey) =>
    (await collaboration.threadSettings.getThreadSettings(thread)).connectors

const storeOf = (
  { config }: Pick<StoragePorts, 'config'>,
  listConnectors: StoragePorts['config']['listConnectors'],
): ConnectorGatewayOptions['config'] => ({
  getBinding: id => config.getBinding(id),
  getConnector: id => config.getConnector(id),
  listConnectors,
  getChannelDefaults: id => config.getChannelDefaults(id),
})

/** The Connector gateway over the stored definitions and channel bindings, read on every turn. */
export function connectorToolsFor(
  { channels }: Pick<AppConfig, 'channels'>,
  ports: Pick<StoragePorts, 'collaboration' | 'config' | 'connectors' | 'integrity'>,
  key: ConnectorKey,
  logger: Logger,
): ConnectorToolsWiring {
  const definitions = () => ports.config.listConnectors()
  const gateway = new ConnectorGateway({
    config: storeOf(ports, definitions),
    state: ports.connectors.state,
    audit: ports.connectors.audit,
    ledger: ports.integrity,
    key,
    logger,
  })
  return {
    sandbox: sandboxConnectors({
      gateway,
      selected: selectionOf(ports),
      logger,
      mark: async write => lookupMarker(await definitions().catch(() => []))(write),
    }),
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
