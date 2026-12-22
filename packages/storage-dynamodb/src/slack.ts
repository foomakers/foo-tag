import type { PersistResult, RawEventKey, RawEventStore, SlackStore } from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const sk = (k: RawEventKey): string => `${k.teamId}#${k.channelId}#${k.eventId}`

/** Dedup is a conditional put on the (team, channel, event) item. */
export class DynamoRawEventStore implements RawEventStore {
  constructor(private readonly t: Table) {}

  async persist(k: RawEventKey, payload: object, changePending: boolean): Promise<PersistResult> {
    const isNew = await this.t.put(
      { pk: P.rawEvents, sk: sk(k), payload: JSON.stringify(payload), changePending },
      'attribute_not_exists(pk)',
    )
    return { isNew }
  }

  async isChangePending(k: RawEventKey): Promise<boolean> {
    return (await this.t.get(P.rawEvents, sk(k)))?.['changePending'] === true
  }

  async clearChangePending(k: RawEventKey): Promise<void> {
    await this.t.update(P.rawEvents, sk(k), {
      expr: 'SET changePending = :f',
      cond: 'changePending = :t',
      values: { ':f': false, ':t': true },
    })
  }

  async deferRefusal(k: RawEventKey, threadTs: string): Promise<void> {
    await this.t.put({ pk: P.refusals, sk: sk(k), threadTs }, 'attribute_not_exists(pk)')
  }

  async claimRefusal(k: RawEventKey): Promise<string | undefined> {
    return (await this.t.take(P.refusals, sk(k)))?.['threadTs'] as string | undefined
  }
}

export const slackStore = (t: Table): SlackStore => ({ rawEvents: new DynamoRawEventStore(t) })
