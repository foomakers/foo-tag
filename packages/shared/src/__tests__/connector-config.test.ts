import { describe, expect, it } from 'vitest'
import { connectorDefinitionSchema, operationList } from '../connector-config.js'

const preset = { id: 'linear', preset: 'linear', keyRef: 'LINEAR_MCP_KEY' }
const custom = {
  id: 'crm',
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get_account', 'list_accounts'],
}

describe('connectorDefinitionSchema', () => {
  it.each([
    ['a catalog preset', preset],
    ['a preset with an allow list', { ...preset, allowTools: ['ListIssues'] }],
    ['a custom server', custom],
    ['a custom server with an allow list', { ...custom, allowTools: ['get_account'] }],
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
})
