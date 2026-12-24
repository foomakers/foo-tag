import {
  operationList,
  writeToolsOf,
  type CatalogWriteTool,
  type ConnectorAuditLog,
  type ConnectorCallRecord,
  type ConnectorDefinition,
  type ConnectorStateStore,
  type ConfigStore,
} from '@learnn/shared'
import { CATALOG } from './catalog.js'
import { callKey } from './call-key.js'
import {
  runWrite,
  truncate,
  type GatewayOperation,
  type WriteLedger,
  type WriteReport,
} from './write.js'
import {
  HttpMcpClient,
  McpError,
  type McpClient,
  type McpServer,
  type McpTool,
} from './mcp-client.js'

export interface GatewayTool {
  name: string
  description: string
  inputSchema: Record<string, unknown> & { type: 'object' }
}

export interface GatewayCaller {
  channelId: string
  threadTs: string
  userId: string
  /** Ledger run id of the turn; never reaches the audit record. */
  turnId: string
  /** The thread's own selection; absent ⇒ the channel default, or every enabled Connector without one. */
  connectors?: readonly string[] | undefined
}

export interface GatewayResult {
  ok: boolean
  content: string
  /** Set for writes only. */
  operation?: GatewayOperation
}

export type GatewayEnableResult = { ok: true; tools: string[] } | { ok: false; reason: string }

interface Target {
  server: { url: string; headers?: Record<string, string> }
  readTools: readonly string[]
}

export function target(def: ConnectorDefinition): Target {
  if (def.preset) {
    const entry = CATALOG[def.preset]
    const { write, readTools } = entry
    const writing = write && def.enabledWrites?.length
    const url = (writing && write.url) || entry.url
    const headers = writing ? write.headers : entry.headers
    return { server: { url, ...(headers && { headers }) }, readTools }
  }
  return { server: { url: def.url ?? '' }, readTools: def.readTools ?? [] }
}

const operations = (def: ConnectorDefinition) =>
  operationList(target(def).readTools, def.allowTools, writeToolsOf(def), def.enabledWrites)

export interface ConnectorGatewayOptions {
  config: Pick<ConfigStore, 'getBinding' | 'getConnector' | 'getChannelDefaults'>
  state: ConnectorStateStore
  audit: ConnectorAuditLog
  ledger: WriteLedger
  key: (ref: string) => string | undefined
  client?: McpClient
  logger: { warn: (...entry: unknown[]) => void }
  now?: () => Date
}

type Outcome = ConnectorCallRecord['outcome']

const TTL_MS = 5 * 60_000
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const TOOL = /^[A-Za-z0-9_-]{1,128}$/
const stateKey = (id: string) => `mcp:${id}`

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

/** The first argument of the call that the catalog refuses, unless it is off. */
function refusedArg(tool: CatalogWriteTool | undefined, input: unknown): string | undefined {
  const args = (input ?? {}) as Record<string, unknown>
  return tool?.refusedArgs?.find(a => (args[a] ?? false) !== false)
}

export class ConnectorGateway {
  private readonly client: McpClient
  private readonly now: () => Date
  private readonly cache = new Map<string, { at: number; tools: McpTool[] }>()

  constructor(private readonly options: ConnectorGatewayOptions) {
    this.client = options.client ?? new HttpMcpClient()
    this.now = options.now ?? (() => new Date())
  }

  async enabledFor(channelId: string, selected?: readonly string[]): Promise<string[]> {
    return (await this.definitions(channelId, selected)).map(d => d.id)
  }

  /** Writes the admin enabled for the channel, as `<connector>.<tool>`. */
  async writesFor(channelId: string, selected?: readonly string[]): Promise<string[]> {
    return (await this.definitions(channelId, selected)).flatMap(d =>
      (d.enabledWrites ?? []).map(w => `${d.id}.${w}`),
    )
  }

  async toolsFor(channelId: string, selected?: readonly string[]): Promise<GatewayTool[]> {
    const tools: GatewayTool[] = []
    for (const def of await this.definitions(channelId, selected)) {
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
    const { turnId, connectors, ...audited } = caller
    const def = await this.granted(caller.channelId, connector, tool, connectors)
    const record = async (outcome: Outcome, sent = false) => {
      const entry = { ...audited, connector, tool, outcome, at: this.now().toISOString() }
      if (!sent) return this.options.audit.append(entry)
      // A write already left: its outcome stands even when the audit cannot be written.
      await this.options.audit.append(entry).catch(error => {
        this.options.logger.warn({ connector, tool, err: error }, 'connector audit failed')
      })
    }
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
    const server = { ...target(def).server, key }
    const writeTool = writeToolsOf(def).find(w => w.name === tool)
    const banned = refusedArg(writeTool, input)
    if (banned) return fail('rejected-grant', `${banned} is not allowed for ${name}`)
    if (writeTool) {
      const call = { ...audited, connector, tool, key, server, input }
      const report = await this.write(turnId, writeTool.idempotent === true, call)
      await record(report.outcome, true)
      return report.result
    }
    try {
      const result = await this.client.callTool(server, tool, input)
      if (result.text.includes(key)) return fail('upstream-error', 'result dropped')
      await record(result.isError ? 'upstream-error' : 'ok')
      return { ok: !result.isError, content: truncate(result.text) }
    } catch (error) {
      if (!(error instanceof McpError)) throw error
      await this.onError(connector, error)
      return fail('upstream-error', `connector ${connector} failed: ${error.kind}`)
    }
  }

  private async write(
    runId: string,
    idempotent: boolean,
    c: { channelId: string; threadTs: string; connector: string; tool: string } & {
      key: string
      server: McpServer
      input: unknown
    },
  ): Promise<WriteReport> {
    const report = await runWrite({
      ledger: this.options.ledger,
      runId,
      callKey: callKey(c, c.input),
      type: `${c.connector}.${c.tool}`,
      input: (c.input ?? {}) as Record<string, unknown>,
      idempotent,
      key: c.key,
      send: () => this.client.callTool(c.server, c.tool, c.input),
      warn: (...entry) => this.options.logger.warn(...entry),
    })
    if (report.error) await this.onError(c.connector, report.error)
    return report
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
      if (!names.some(op => target(def).readTools.includes(op)))
        return { ok: false, reason: 'none of its read tools exist upstream' }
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

  /** Enabled Connectors, narrowed by the thread's selection or else the channel default, never widened. */
  private async definitions(
    channelId: string,
    selected?: readonly string[],
  ): Promise<ConnectorDefinition[]> {
    const { config } = this.options
    const binding = await config.getBinding(channelId)
    const kept = selected ?? (await config.getChannelDefaults(channelId))?.connectors
    const ids = (binding?.connectors ?? []).filter(id => !kept || kept.includes(id))
    const found = await Promise.all(ids.map(id => config.getConnector(id)))
    return found.filter((d): d is ConnectorDefinition => d !== undefined)
  }

  private async granted(
    channelId: string,
    connector: string,
    tool: string,
    selected?: readonly string[],
  ) {
    const def = (await this.definitions(channelId, selected)).find(d => d.id === connector)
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
