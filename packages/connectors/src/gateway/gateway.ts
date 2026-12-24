import {
  operationList,
  type ConnectorAuditLog,
  type ConnectorCallRecord,
  type ConnectorDefinition,
  type ConnectorStateStore,
  type ConfigStore,
} from '@learnn/shared'
import { HttpMcpClient, McpError, type McpClient, type McpTool } from './mcp-client.js'

export interface GatewayTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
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

export interface ConnectorGatewayOptions {
  config: Pick<ConfigStore, 'getBinding' | 'getConnector'>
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
    inputSchema: schema?.['type'] === 'object' ? schema : { type: 'object' },
  }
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
      const ops = operationList(def.readTools ?? [], def.allowTools)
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
      const result = await this.client.callTool({ url: def.url ?? '', key }, tool, input)
      if (result.text.includes(key)) return fail('upstream-error', 'result dropped')
      await record(result.isError ? 'upstream-error' : 'ok')
      return { ok: !result.isError, content: truncate(result.text) }
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      await this.onError(connector, error)
      return fail('upstream-error', `connector ${connector} failed: ${error.kind}`)
    }
  }

  private key(def: ConnectorDefinition): string | undefined {
    const key = this.options.key(def.keyRef)
    return key?.trim() ? key : undefined
  }

  private async onError(connector: string, error: McpError): Promise<void> {
    this.options.logger.warn('connector call failed', connector, error.kind)
    if (error.kind === 'unauthorized') {
      await this.options.state.markUnavailable(stateKey(connector), 'revoked')
    }
  }

  private async definitions(channelId: string): Promise<ConnectorDefinition[]> {
    const binding = await this.options.config.getBinding(channelId)
    const found = await Promise.all(
      (binding?.connectors ?? []).map(id => this.options.config.getConnector(id)),
    )
    return found.filter((d): d is ConnectorDefinition => d !== undefined)
  }

  private async granted(channelId: string, connector: string, tool: string) {
    const def = (await this.definitions(channelId)).find(d => d.id === connector)
    return def && operationList(def.readTools ?? [], def.allowTools).includes(tool)
      ? def
      : undefined
  }

  /** Upstream tools, cached; `undefined` when unavailable (the caller still names the operations). */
  private async upstreamTools(def: ConnectorDefinition): Promise<McpTool[] | undefined> {
    const hit = this.cache.get(def.id)
    if (hit && this.now().getTime() - hit.at < TTL_MS) return hit.tools
    const key = this.key(def)
    if (!key || (await this.options.state.isBlocked(stateKey(def.id)))) return undefined
    try {
      const listed = await this.client.listTools({ url: def.url ?? '', key })
      const tools = listed.filter(t => !JSON.stringify(t).includes(key))
      this.cache.set(def.id, { at: this.now().getTime(), tools })
      return tools
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      await this.onError(def.id, error)
      return undefined
    }
  }
}
