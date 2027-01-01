import { randomUUID, createHash } from 'node:crypto'
import type { ThreadKey } from '@learnn/shared'
import { Table, createDocClient, configFromEnv } from '@learnn/storage-dynamodb'
import {
  memberProviderKey,
  type PersonalRevocations,
  type PersonalScope,
} from './personal-request.js'
const partition = 'PERSONAL_PROVIDER_EPOCH_V1'
const threadPartition = 'PERSONAL_THREAD_EPOCH_V1'
const initial = 'initial'
function threadKey(thread: ThreadKey) {
  return createHash('sha256')
    .update(JSON.stringify([thread.teamId, thread.channelId, thread.threadTs]))
    .digest('hex')
}
async function readEpoch(table: Table, pk: string, sk: string) {
  const row = await table.get(pk, sk)
  if (!row) return initial
  if (typeof row['epoch'] !== 'string' || !row['epoch']) throw Error('Personal epoch unavailable')
  return row['epoch']
}
export class MemoryPersonalRevocations implements PersonalRevocations {
  private readonly epochs = new Map<string, string>()
  private readonly threads = new Map<string, string>()
  async epoch(scope: PersonalScope) {
    return this.epochs.get(memberProviderKey(scope)) ?? initial
  }
  async revoke(scope: PersonalScope) {
    this.epochs.set(memberProviderKey(scope), randomUUID())
  }
  async threadEpoch(thread: ThreadKey) {
    return this.threads.get(threadKey(thread)) ?? initial
  }
  async stopThread(thread: ThreadKey) {
    this.threads.set(threadKey(thread), randomUUID())
  }
}
/** Strongly consistent owner/provider epoch in the existing table; no new queue, no provider material. */
export function personalRevocations(table: Table): PersonalRevocations {
  return {
    epoch: scope => readEpoch(table, partition, memberProviderKey(scope)),
    threadEpoch: thread => readEpoch(table, threadPartition, threadKey(thread)),
    async revoke(scope) {
      await table.put({ pk: partition, sk: memberProviderKey(scope), epoch: randomUUID() })
    },
    async stopThread(thread) {
      await table.put({ pk: threadPartition, sk: threadKey(thread), epoch: randomUUID() })
    },
  }
}
export function personalRevocationsFromEnv(
  env: Record<string, string | undefined>,
): PersonalRevocations {
  if (!env['DYNAMODB_TABLE']) {
    const unavailable = async () => {
      throw Error('Personal revocation store unavailable')
    }
    return {
      epoch: unavailable,
      threadEpoch: unavailable,
      revoke: unavailable,
      stopThread: unavailable,
    }
  }
  const config = configFromEnv(env)
  return personalRevocations(new Table(createDocClient(config), config.table))
}
