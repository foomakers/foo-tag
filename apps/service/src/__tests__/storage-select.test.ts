import { describe, expect, it } from 'vitest'
import { openDb } from '@learnn/storage-sqlite'
import { selectStorage } from '../storage-select.js'

const endpoint = process.env['DYNAMODB_ENDPOINT']

describe('selectStorage', () => {
  it('unset composes SQLite', async () => {
    const db = openDb(':memory:')
    const { ports } = await selectStorage({}, ':memory:', db)
    await ports.config.putWorkspace({ client: 'slack', botUserId: 'U1', botName: 'bot' })
    expect(await ports.config.getWorkspace('slack')).toMatchObject({ botUserId: 'U1' })
  })

  it('rejects an unknown STORAGE', async () => {
    expect(() => selectStorage({ STORAGE: 'redis' }, ':memory:')).toThrow('STORAGE')
  })

  it('dynamodb without DYNAMODB_TABLE fails fast', async () => {
    await expect(selectStorage({ STORAGE: 'dynamodb' }, ':memory:')).rejects.toThrow(
      'DYNAMODB_TABLE',
    )
  })

  it.skipIf(!endpoint)('dynamodb with a missing table names it', async () => {
    const env = { STORAGE: 'dynamodb', DYNAMODB_TABLE: 'absent-table', DYNAMODB_ENDPOINT: endpoint }
    await expect(selectStorage(env, ':memory:')).rejects.toThrow('"absent-table"')
  })
})
