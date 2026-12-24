import {
  operationList,
  type ConnectorAuditLog,
  type ConnectorCallRecord,
  type ConnectorDefinition,
  type ConnectorStateStore,
  type ConfigStore,
} from '@learnn/shared'
import { CATALOG } from './catalog.js'
import { HttpMcpClient, McpError, type McpClient, type McpTool } from './mcp-client.js'

export interface GatewayTool {
  name: string
  description: string
  inputSchema: Record<string, unknown> & { type: 'object' }
}

export interface GatewayCaller {
  channelId: string
  threadTs: string
  userId: string
}

export interface GatewayResult {
  ok: boolean
  content: string
}

export type GatewayEnableResult = { ok: true; tools: string[] } | { ok: false; reason: string }

interface Target {
  server: { url: string; headers?: Record<string, string> }
  readTools: readonly string[]
}

function target(def: ConnectorDefinition): Target {
  if (def.preset) {
    const { url, headers, readTools } = CATALOG[def.preset]
    return { server: { url, ...(headers && { headers }) }, readTools }
  }
  return { server: { url: def.url ?? '' }, readTools: def.readTools ?? [] }
}

const operations = (def: ConnectorDefinition) =>
  operationList(target(def).readTools, def.allowTools)

export interface ConnectorGatewayOptions {
  config: Pick<ConfigStore, 'getBinding' | 'getConnector' | 'getChannelDefaults'>
  state: ConnectorStateStore
  audit: ConnectorAuditLog
  key: (ref: string) => string | undefined
  client?: McpClient
  logger: { warn: (...entry: unknown[]) => void }
  now?: () => Date
}

type Outcome = ConnectorCallRecord['outcome']

const LIMIT = 16 * 1024
const MARK = '\n[truncated]'
const TTL_MS = 5 * 60_000
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const TOOL = /^[A-Za-z0-9_-]{1,128}$/
const stateKey = (id: string) => `mcp:${id}`

function truncate(text: string): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= LIMIT) return text
  let end = LIMIT - MARK.length
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString() + MARK
}

function parseName(name: string): { connector: string; tool: string } {
  const at = name.indexOf('__')
  const connector = at < 0 ? '' : name.slice(0, at)
  const tool = at < 0 ? name : name.slice(at + 2)
  return {
    connector: ID.test(connector) ? connector : 'unknown',
    tool: TOOL.test(tool) ? tool : 'unknown',
  }
}

function toTool(id: string, op: string, found?: McpTool): GatewayTool {
  const schema = found?.inputSchema
  return {
    name: `${id}__${op}`,
    description: found?.description ?? '',
    inputSchema: { ...(schema?.['type'] === 'object' && schema), type: 'object' },
  }
}

function failure({ kind, status }: McpError): string {
  if (kind === 'unauthorized')
    return 'the server refused the key (only static keys work, not OAuth)'
  if (kind === 'timeout') return 'the server timed out'
  return status ? `the server failed (HTTP ${status})` : 'the server failed'
}

export class ConnectorGateway {
  private readonly client: McpClient
  private readonly now: () => Date
  private readonly cache = new Map<string, { at: number; tools: McpTool[] }>()

  constructor(private readonly options: ConnectorGatewayOptions) {
    this.client = options.client ?? new HttpMcpClient()
    this.now = options.now ?? (() => new Date())
  }

  async enabledFor(channelId: string): Promise<string[]> {
    return (await this.definitions(channelId)).map(d => d.id)
  }

  async toolsFor(channelId: string): Promise<GatewayTool[]> {
    const tools: GatewayTool[] = []
    for (const def of await this.definitions(channelId)) {
      const ops = operations(def)
      const upstream = await this.upstreamTools(def)
      for (const op of ops) {
        const found = upstream?.find(t => t.name === op)
        if (!upstream || found) tools.push(toTool(def.id, op, found))
      }
    }
    return tools
  }

  async call(caller: GatewayCaller, name: string, input: unknown): Promise<GatewayResult> {
    const { connector, tool } = parseName(name)
    const def = await this.granted(caller.channelId, connector, tool)
    const record = (outcome: Outcome) =>
      this.options.audit.append({
        ...caller,
        connector,
        tool,
        outcome,
        at: this.now().toISOString(),
      })
    const fail = async (outcome: Outcome, content: string) => {
      await record(outcome)
      return { ok: false, content }
    }
    if (!def) return fail('rejected-grant', `tool ${name} is not available`)
    if (await this.options.state.isBlocked(stateKey(connector))) {
      return fail('rejected-no-key', `connector ${connector} is revoked: it needs a new key`)
    }
    const key = this.key(def)
    if (!key) return fail('rejected-no-key', `connector ${connector} has no key configured`)
    try {
      const result = await this.client.callTool({ ...target(def).server, key }, tool, input)
      if (result.text.includes(key)) return fail('upstream-error', 'result dropped')
      await record(result.isError ? 'upstream-error' : 'ok')
      return { ok: !result.isError, content: truncate(result.text) }
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      await this.onError(connector, error)
      return fail('upstream-error', `connector ${connector} failed: ${error.kind}`)
    }
  }

  /** Verifies the server with the key (always asks, ignores a revocation) and marks it available. */
  async enable(id: string): Promise<GatewayEnableResult> {
    const def = await this.options.config.getConnector(id)
    if (!def) return { ok: false, reason: `unknown connector ${id}` }
    const key = this.key(def)
    if (!key) return { ok: false, reason: `${def.keyRef} is not set` }
    try {
      const tools = await this.client.listTools({ ...target(def).server, key })
      const usable = this.remember(def, key, tools)
      const names = operations(def).filter(op => usable.some(t => t.name === op))
      if (names.length === 0) return { ok: false, reason: 'none of its read tools exist upstream' }
      await this.options.state.markAvailable(stateKey(id))
      return { ok: true, tools: names }
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      await this.onError(id, error)
      return { ok: false, reason: failure(error) }
    }
  }

  private remember(def: ConnectorDefinition, key: string, listed: McpTool[]): McpTool[] {
    const tools = listed.filter(t => !JSON.stringify(t).includes(key))
    this.cache.set(def.id, { at: this.now().getTime(), tools })
    return tools
  }

  private key(def: ConnectorDefinition): string | undefined {
    const key = this.options.key(def.keyRef)
    return key?.trim() || undefined
  }

  private async onError(connector: string, error: McpError): Promise<void> {
    this.options.logger.warn({ connector, reason: error.kind }, 'connector call failed')
    if (error.kind === 'unauthorized') {
      await this.options.state.markUnavailable(stateKey(connector), 'revoked')
    }
  }

  /** Enabled Connectors, narrowed by the channel default, never widened. */
  private async definitions(channelId: string): Promise<ConnectorDefinition[]> {
    const { config } = this.options
    const binding = await config.getBinding(channelId)
    const { connectors: narrowed } = (await config.getChannelDefaults(channelId)) ?? {}
    const ids = (binding?.connectors ?? []).filter(id => !narrowed || narrowed.includes(id))
    const found = await Promise.all(ids.map(id => config.getConnector(id)))
    return found.filter((d): d is ConnectorDefinition => d !== undefined)
  }

  private async granted(channelId: string, connector: string, tool: string) {
    const def = (await this.definitions(channelId)).find(d => d.id === connector)
    return def && operations(def).includes(tool) ? def : undefined
  }

  /** Upstream tools, cached; `undefined` when unavailable (the caller still names the operations). */
  private async upstreamTools(def: ConnectorDefinition): Promise<McpTool[] | undefined> {
    const hit = this.cache.get(def.id)
    if (hit && this.now().getTime() - hit.at < TTL_MS) return hit.tools
    const key = this.key(def)
    if (!key || (await this.options.state.isBlocked(stateKey(def.id)))) return undefined
    try {
      return this.remember(def, key, await this.client.listTools({ ...target(def).server, key }))
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      await this.onError(def.id, error)
      return undefined
    }
  }
}
