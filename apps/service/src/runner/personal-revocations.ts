import { randomUUID } from 'node:crypto'
import { Table, createDocClient, configFromEnv } from '@learnn/storage-dynamodb'
import {
  memberProviderKey,
  type PersonalRevocations,
  type PersonalScope,
} from './personal-request.js'
const partition = 'PERSONAL_PROVIDER_EPOCH_V1'
const initial = 'initial'
export class MemoryPersonalRevocations implements PersonalRevocations {
  private readonly epochs = new Map<string, string>()
  async epoch(scope: PersonalScope) {
    return this.epochs.get(memberProviderKey(scope)) ?? initial
  }
  async revoke(scope: PersonalScope) {
    this.epochs.set(memberProviderKey(scope), randomUUID())
  }
}
/** Strongly consistent owner/provider epoch in the existing table; no new queue, no provider material. */
export function personalRevocations(table: Table): PersonalRevocations {
  return {
    async epoch(scope) {
      const row = await table.get(partition, memberProviderKey(scope))
      if (!row) return initial
      if (typeof row['epoch'] !== 'string' || !row['epoch'])
        throw Error('Personal epoch unavailable')
      return row['epoch']
    },
    async revoke(scope) {
      await table.put({ pk: partition, sk: memberProviderKey(scope), epoch: randomUUID() })
    },
  }
}
export function personalRevocationsFromEnv(env: Record<string, string | undefined>) {
  const config = configFromEnv(env)
  return personalRevocations(new Table(createDocClient(config), config.table))
}
