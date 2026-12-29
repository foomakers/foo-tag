import { describe, expect, it } from 'vitest'
import { connectorDefinitionSchema, operationList, writeToolsOf } from '../connector-config.js'

const preset = { id: 'linear', preset: 'linear', keyRef: 'LINEAR_MCP_KEY' }
const custom = {
  id: 'crm',
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get_account', 'list_accounts'],
}

const writable = {
  ...custom,
  writeTools: [
    { name: 'create_account', lookup: { tool: 'get_account', args: { id: '{ref}' } } },
    { name: 'set_owner', idempotent: true },
  ],
}

const managed = { keyRef: 'connector/crm:3', keyHint: '19cd', on: true, channels: ['C1'] }

describe('a definition saved in the console (#157)', () => {
  it.each([
    ['a preset', { ...preset, ...managed, keyRef: 'connector/linear:1', on: false }],
    ['a custom server with no read tool yet', { ...custom, ...managed, readTools: [] }],
    ['an environment key kept', { ...preset, on: true, channels: [] }],
  ])('accepts %s', (_, definition) => {
    expect(connectorDefinitionSchema.parse(definition)).toStrictEqual(definition)
  })

  it.each([
    ['a hint without a saved key', { ...preset, keyHint: '19cd' }],
    ['a saved key without a hint', { ...custom, ...managed, keyHint: undefined }],
    ['a hint longer than 4 characters', { ...custom, ...managed, keyHint: 'sk-19cd' }],
    ['the key of another Connector', { ...preset, ...managed }],
  ])('rejects %s', (_, definition) => {
    expect(connectorDefinitionSchema.safeParse(definition).success).toBe(false)
  })
})

describe('connectorDefinitionSchema', () => {
  it.each([
    ['a catalog preset', preset],
    ['a preset enabling writes', { ...preset, enabledWrites: ['CreateIssue', 'UpdateIssue'] }],
    ['a preset with an allow list', { ...preset, allowTools: ['ListIssues'] }],
    ['a custom server', custom],
    ['a custom server with an allow list', { ...custom, allowTools: ['get_account'] }],
    ['a write list with nothing enabled', writable],
    ['an enabled write of the write list', { ...writable, enabledWrites: ['set_owner'] }],
  ])('accepts %s unchanged', (_, definition) => {
    expect(connectorDefinitionSchema.parse(definition)).toStrictEqual(definition)
  })

  it.each([
    ['neither preset nor url', { id: 'x', keyRef: 'K' }],
    ['both preset and url', { ...custom, preset: 'linear' }],
    ['an unknown preset', { ...preset, preset: 'jira' }],
    ['a custom server without a read list', { ...custom, readTools: undefined }],
    ['a custom server with an empty read list', { ...custom, readTools: [] }],
    ['a preset redefining its read list', { ...preset, readTools: ['create_issue'] }],
    ['a plain http url', { ...custom, url: 'http://mcp.example.com/mcp' }],
    ['credentials in the url', { ...custom, url: 'https://user:pw@mcp.example.com/mcp' }],
    ['a query in the url', { ...custom, url: 'https://mcp.example.com/mcp?api_key=1' }],
    ['a key value instead of a name', { ...preset, keyRef: 'lin_api_0123456789' }],
    ['an id that breaks tool names', { ...preset, id: 'my__linear' }],
    ['a tool name the model cannot call', { ...custom, readTools: ['get account'] }],
    ['an enabled write without a write list', { ...custom, enabledWrites: ['create_account'] }],
    ['an enabled write outside the write list', { ...writable, enabledWrites: ['drop_account'] }],
    ['an enabled write that is a read tool', { ...writable, enabledWrites: ['get_account'] }],
    ['a preset enabling a write its catalog lacks', { ...preset, enabledWrites: ['DeleteIssue'] }],
    ['a preset redefining its write list', { ...preset, writeTools: [{ name: 'CreateIssue' }] }],
    ['a tool listed as read and write', { ...custom, writeTools: [{ name: 'get_account' }] }],
    [
      'a lookup that is not a read tool',
      { ...custom, writeTools: [{ name: 'w', lookup: { tool: 'x', args: { id: '{ref}' } } }] },
    ],
    [
      'a lookup that ignores the reference',
      { ...custom, writeTools: [{ name: 'w', lookup: { tool: 'get_account', args: {} } }] },
    ],
    ['an unknown write tool field', { ...custom, writeTools: [{ name: 'w', key: 'v' }] }],
  ])('rejects %s', (_, definition) => {
    expect(connectorDefinitionSchema.safeParse(definition).success).toBe(false)
  })

  it.each(['key', 'token', 'secret', 'apiKey', 'headers'])('rejects a %s field', field => {
    expect(connectorDefinitionSchema.safeParse({ ...preset, [field]: 'v' }).success).toBe(false)
  })
})

describe('operationList', () => {
  it('is the intersection of read and allow lists: allowing a write grants nothing', () => {
    expect(operationList(['get', 'list'], ['list', 'create'])).toEqual(['list'])
  })

  it('is the whole read list when the allow list is omitted, nothing when it is empty', () => {
    expect(operationList(['get', 'list'], undefined)).toEqual(['get', 'list'])
    expect(operationList(['get', 'list'], [])).toEqual([])
  })

  it('adds only the writes that are both listed and enabled', () => {
    const writes = [{ name: 'create' }, { name: 'update' }]
    expect(operationList(['get'], undefined, writes, ['update', 'drop'])).toEqual(['get', 'update'])
    expect(operationList(['get'], [], writes, ['create'])).toEqual(['create'])
    expect(operationList(['get'], ['create'], writes)).toEqual([])
  })
})

describe('writeToolsOf', () => {
  it('is the declared list of a custom server, empty when none is declared', () => {
    expect(writeToolsOf(connectorDefinitionSchema.parse(writable))).toEqual(writable.writeTools)
    expect(writeToolsOf(connectorDefinitionSchema.parse(custom))).toEqual([])
  })
})
