import {
  CONNECTOR_PRESETS,
  connectorChangeSchema,
  connectorDefinitionSchema,
  isToolName,
  keyHint,
  writeToolsOf,
  type ChannelBinding,
  type ConfigStore,
  type ConnectorChange,
  type ConnectorDefinition,
  type ConnectorState,
  type ConnectorStateStore,
  type ConnectorToolChoice,
  type Logger,
  type SecretStore,
} from '@learnn/shared'
import { stateKey, target, usableTools } from './gateway/gateway.js'
import { HttpMcpClient, McpError, type McpClient } from './gateway/mcp-client.js'

export interface ConnectorAdminDeps {
  config: Pick<ConfigStore, 'getConnector' | 'listConnectors' | 'saveConnector'>
  state: Pick<ConnectorStateStore, 'list'>
  /** Write-only: a stored key is never read here (ADR-018). */
  secrets: Pick<SecretStore, 'put'>
  /** The configured channels, and which environment variables hold a key. */
  environment: {
    channels: readonly Pick<ChannelBinding, 'channelId' | 'connectors'>[]
    hasKey: (ref: string) => boolean
  }
  client?: McpClient
  logger: Pick<Logger, 'info'>
}

export interface ConnectorView {
  id: string
  /** From the catalog, which types its tools; the admin types a custom server's. */
  preset: boolean
  url?: string
  /** Null when the Connector has no key yet. */
  key: { source: 'environment' } | { source: 'console'; hint: string } | null
  on: boolean
  status: 'available' | 'revoked' | 'unavailable'
  tools: ConnectorToolChoice[]
  channels: string[]
}

export type ConnectorSaveOutcome =
  | { status: 'saved' | 'key-required' | 'key-refused' | 'key-unreachable' | 'no-tools' }
  | { status: 'invalid'; field: string }

const presetOf = (id: string) => CONNECTOR_PRESETS.find(p => p === id)

/** A Connector nobody configured: no key yet. A new server's tools are unknown until it is asked. */
function blank(id: string, url?: string): ConnectorDefinition {
  const preset = presetOf(id)
  return { id, keyRef: '', ...(preset ? { preset } : { url, readTools: [] }) }
}

function toolsOf(def: ConnectorDefinition): ConnectorToolChoice[] {
  const { allowTools, enabledWrites = [] } = def
  return [
    ...target(def).readTools.map(name => ({
      name,
      read: true,
      enabled: allowTools?.includes(name) ?? true,
    })),
    ...writeToolsOf(def).map(({ name }) => ({
      name,
      read: false,
      enabled: enabledWrites.includes(name),
    })),
  ]
}

function channelsOf({ environment }: ConnectorAdminDeps, def: ConnectorDefinition): string[] {
  const enabled = environment.channels.filter(c =>
    def.channels ? def.channels.includes(c.channelId) : c.connectors?.includes(def.id),
  )
  return enabled.map(c => c.channelId)
}

function keyOf({ environment }: ConnectorAdminDeps, def: ConnectorDefinition) {
  if (def.keyHint) return { source: 'console' as const, hint: def.keyHint }
  return environment.hasKey(def.keyRef) ? { source: 'environment' as const } : null
}

function viewOf(
  deps: ConnectorAdminDeps,
  def: ConnectorDefinition,
  state?: ConnectorState,
): ConnectorView {
  const channels = channelsOf(deps, def)
  const down = state?.reason === 'revoked' ? 'revoked' : 'unavailable'
  return {
    id: def.id,
    preset: def.preset !== undefined,
    ...(def.url && { url: def.url }),
    key: keyOf(deps, def),
    on: def.on ?? channels.length > 0,
    status: state?.status === 'unavailable' ? down : 'available',
    tools: toolsOf(def),
    channels,
  }
}

/** The configured Connectors and the rest of the catalog, by id. */
export async function listConnectors(deps: ConnectorAdminDeps): Promise<ConnectorView[]> {
  const [stored, states] = await Promise.all([deps.config.listConnectors(), deps.state.list()])
  const missing = CONNECTOR_PRESETS.filter(id => !stored.some(d => d.id === id))
  return [...stored, ...missing.map(id => blank(id))]
    .map(def =>
      viewOf(
        deps,
        def,
        states.find(s => s.connector === stateKey(def.id)),
      ),
    )
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** The definition with the admin's choices; a tool the change leaves out is off. */
function applied(def: ConnectorDefinition, change: ConnectorChange): ConnectorDefinition {
  const { on, channels } = change
  const tools = toolsOf(def).map(tool => {
    const choice = change.tools.find(t => t.name === tool.name)
    const read = def.preset ? tool.read : (choice?.read ?? tool.read)
    return { name: tool.name, read, enabled: choice?.enabled ?? false }
  })
  const names = (read: boolean) => tools.filter(t => t.read === read).map(t => t.name)
  const enabled = tools.filter(t => t.enabled).map(t => t.name)
  const writes = names(false)
  return {
    ...def,
    ...(!def.preset && {
      readTools: names(true),
      writeTools: writes.map(name => writeToolsOf(def).find(w => w.name === name) ?? { name }),
    }),
    allowTools: names(true).filter(name => enabled.includes(name)),
    enabledWrites: writes.filter(name => enabled.includes(name)),
    on,
    channels,
  }
}

const withKey = (def: ConnectorDefinition, keyRef: string, key: string): ConnectorDefinition => ({
  ...def,
  keyRef,
  keyHint: keyHint(key),
})

const invalid = (field: PropertyKey | undefined): ConnectorSaveOutcome => ({
  status: 'invalid',
  field: typeof field === 'string' ? field : 'change',
})

/** The field that makes a well-formed change unacceptable. */
function wrongField(
  { environment }: ConnectorAdminDeps,
  stored: ConnectorDefinition | undefined,
  { id, url, tools, channels }: ConnectorChange,
): string | undefined {
  if (url && (stored || presetOf(id))) return 'id'
  const def = stored ?? blank(id, url)
  if (!def.preset && !def.url) return 'url'
  if (channels.some(c => !environment.channels.some(e => e.channelId === c))) return 'channels'
  const known = toolsOf(def)
  return tools.some(t => !known.some(k => k.name === t.name)) ? 'tools' : undefined
}

/** Why a change cannot be saved, decided before the server is asked anything. */
function refusal(
  deps: ConnectorAdminDeps,
  stored: ConnectorDefinition | undefined,
  change: ConnectorChange,
): ConnectorSaveOutcome | undefined {
  const wrong = wrongField(deps, stored, change)
  if (wrong) return invalid(wrong)
  const { id, url, key } = change
  const next = applied(stored ?? blank(id, url), change)
  if (!key && !keyOf(deps, next)) return { status: 'key-required' }
  if (key && JSON.stringify(next).includes(key)) return invalid('key')
  const saved = key ? withKey(next, `connector/${id}:1`, key) : next
  return connectorDefinitionSchema.safeParse(saved).success ? undefined : invalid('tools')
}

/** Asks the server for its tools with the new key; a custom server's new ones come off, as writes. */
async function verified(
  { client = new HttpMcpClient() }: ConnectorAdminDeps,
  def: ConnectorDefinition,
  key: string,
): Promise<ConnectorDefinition | ConnectorSaveOutcome> {
  try {
    const found = (await usableTools(client, def, key)).map(t => t.name).filter(isToolName)
    const { readTools } = target(def)
    if (!found.some(name => !def.preset || readTools.includes(name))) return { status: 'no-tools' }
    if (def.preset) return def
    const writes = writeToolsOf(def)
    const known = [...readTools, ...writes.map(w => w.name)]
    const added = [...new Set(found)].filter(name => !known.includes(name))
    return { ...def, writeTools: [...writes, ...added.map(name => ({ name }))] }
  } catch (error) {
    if (!(error instanceof McpError)) throw error
    const refused = error.kind === 'unauthorized' || error.status === 403
    return { status: refused ? 'key-refused' : 'key-unreachable' }
  }
}

function changedFields(before: ConnectorView, after: ConnectorView, change: ConnectorChange) {
  const differs = (field: 'on' | 'tools' | 'channels') =>
    JSON.stringify(before[field]) !== JSON.stringify(after[field])
  return [
    ...(change.url ? ['url'] : []),
    ...(['on', 'tools', 'channels'] as const).filter(differs),
    ...(change.key ? ['key'] : []),
  ]
}

/**
 * Saves one Connector: a new key is checked with its server, stored as a secret, then its reference
 * is saved with tools and channels in one write that also ends a revocation. A failure at any step
 * leaves the previous key in use; a secrets or store failure throws.
 */
export async function saveConnector(
  deps: ConnectorAdminDeps,
  actor: string,
  request: unknown,
): Promise<ConnectorSaveOutcome> {
  const { data: change, error } = connectorChangeSchema.safeParse(request)
  if (!change) return invalid(error.issues[0]?.path[0])
  const { id, url, key } = change
  const stored = await deps.config.getConnector(id)
  const refused = refusal(deps, stored, change)
  if (refused) return refused

  const def = stored ?? blank(id, url)
  let next = applied(def, change)
  if (key) {
    const outcome = await verified(deps, next, key)
    if ('status' in outcome) return outcome
    next = withKey(outcome, await deps.secrets.put(`connector/${id}`, key), key)
  }
  await deps.config.saveConnector(next, key && stateKey(id))
  const fields = changedFields(viewOf(deps, def), viewOf(deps, next), change)
  deps.logger.info({ actor, target: `connector ${id}`, fields }, 'console setting saved')
  return { status: 'saved' }
}
