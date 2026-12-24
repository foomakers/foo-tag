import { writeToolsOf, type ConnectorDefinition, type ConnectorWriteTool } from '@learnn/shared'
import {
  classifyWriteError,
  invalidInput,
  type WriteConnector,
  type WriteErrorClass,
  type WriteRequest,
} from '../write.js'
import { target } from './gateway.js'
import { HttpMcpClient, McpError, type McpClient } from './mcp-client.js'
import { refused } from './write.js'

const withRef = (value: unknown, ref: string): unknown =>
  value === '{ref}'
    ? ref
    : Array.isArray(value)
      ? value.map(v => withRef(v, ref))
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRef(v, ref)]))
        : value

/** Re-sends and looks up writes the gateway left behind, with the Connector's own server settings. */
function connectorFor(
  def: ConnectorDefinition,
  write: ConnectorWriteTool,
  { key, client }: { key: (ref: string) => string | undefined; client: McpClient },
): WriteConnector {
  const { name: tool, lookup } = write
  const enabled = def.enabledWrites?.includes(tool) ?? false
  const server = () => {
    const k = key(def.keyRef)?.trim()
    return k ? { ...target(def).server, key: k } : undefined
  }
  return {
    operations: [`${def.id}.${tool}`],
    keyless: !(write.idempotent && enabled),
    unverifiable: !lookup,
    async execute(req: WriteRequest) {
      const s = server()
      if (!enabled || !s) throw invalidInput(`${def.id}.${tool} is not enabled or has no key`)
      const result = await client.callTool(s, tool, req.input)
      if (result.isError) throw invalidInput(`${def.id}.${tool} was refused by the server`)
      return { externalRef: '' }
    },
    classifyError: (error: unknown): WriteErrorClass =>
      error instanceof McpError
        ? refused(error)
          ? 'failed'
          : 'uncertain'
        : classifyWriteError(error),
    reconcile: async () => ({ outcome: 'unresolved' }),
    async verifyRef(_op: string, ref: string) {
      const s = server()
      if (!lookup || !s) return false
      const result = await client.callTool(s, lookup.tool, withRef(lookup.args, ref))
      return !result.isError && result.text.includes(ref)
    },
  }
}

/** Write connectors by operation type (`<connector>.<tool>`), for every tool of the write list, enabled or not. */
export function gatewayWriteConnectors(
  definitions: readonly ConnectorDefinition[],
  key: (ref: string) => string | undefined,
  client: McpClient = new HttpMcpClient(),
): (type: string) => WriteConnector | undefined {
  return type => {
    const at = type.indexOf('.')
    const def = definitions.find(d => d.id === type.slice(0, at))
    const write = def && writeToolsOf(def).find(w => w.name === type.slice(at + 1))
    return def && write ? connectorFor(def, write, { key, client }) : undefined
  }
}
