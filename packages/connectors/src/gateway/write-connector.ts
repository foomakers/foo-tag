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

const ID_FIELD = /^(id|identifier|short_id|url)$/
const ID_LINE = /^\s*"?(?:id|identifier|short_id|url)"?:\s*"?([^"\s,]+)"?,?\s*$/gm

/** A UUID, dashed or not, and a page URL that ends with it name the same item. */
const canonical = (id: string) =>
  /[0-9a-f]{32}$/i.exec(id.replace(/[?#].*$/, '').replaceAll('-', ''))?.[0].toLowerCase() ?? id

function idsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(idsIn)
  if (value === null || typeof value !== 'object' || 'error' in value) return []
  return Object.entries(value).flatMap(([k, v]) =>
    ID_FIELD.test(k) && typeof v !== 'object' ? [String(v)] : idsIn(v),
  )
}

/** Ids a lookup answer states as fields, in JSON or in `id: value` lines; prose never counts. */
function idsOf(text: string): string[] {
  try {
    return idsIn(JSON.parse(text))
  } catch {
    return [...text.matchAll(ID_LINE)].map(m => m[1]!)
  }
}

/** Re-sends and looks up writes the gateway left behind, with the Connector's own server settings. */
function connectorFor(
  def: ConnectorDefinition,
  write: ConnectorWriteTool,
  { key, client }: { key: (ref: string) => string | undefined; client: McpClient },
): WriteConnector {
  const { name: tool, lookup } = write
  const enabled = def.enabledWrites?.includes(tool) ?? false
  const readKey = () => key(def.keyRef)?.trim()
  const server = () => {
    const k = readKey()
    return k ? { ...target(def).server, key: k } : undefined
  }
  return {
    operations: [`${def.id}.${tool}`],
    keyless: !(write.idempotent && enabled),
    unverifiable: !lookup,
    get keyMissing() {
      return !readKey()
    },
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
      return !result.isError && idsOf(result.text).map(canonical).includes(canonical(ref))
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
