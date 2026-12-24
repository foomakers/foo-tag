import {
  type Effort,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
  threadSettingsPatchSchema,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const FIELDS = ['model', 'effort', 'connectors', 'environmentId'] as const
const sk = (t: ThreadKey): string => `${t.teamId}#${t.channelId}#${t.threadTs}`

export class DynamoThreadSettings implements ThreadSettingsStore {
  constructor(private readonly t: Table) {}

  async getThreadSettings(thread: ThreadKey): Promise<ThreadSettings> {
    const i = await this.t.get(P.threadSettings, sk(thread))
    const out: ThreadSettings = {}
    if (typeof i?.['model'] === 'string') out.model = i['model']
    if (typeof i?.['effort'] === 'string') out.effort = i['effort'] as Effort
    if (Array.isArray(i?.['connectors'])) out.connectors = i['connectors'] as string[]
    if (typeof i?.['environmentId'] === 'string') out.environmentId = i['environmentId']
    return out
  }

  async setThreadSettings(
    thread: ThreadKey,
    patch: Parameters<ThreadSettingsStore['setThreadSettings']>[1],
  ): Promise<void> {
    threadSettingsPatchSchema.parse(patch)
    const fields = FIELDS.filter(f => f in patch)
    const kept = fields.filter(f => patch[f] !== undefined)
    const sets = kept.map(f => `${f} = :${f}`)
    const removes = fields.filter(f => patch[f] === undefined)
    const expr = [
      sets.length && `SET ${sets.join(', ')}`,
      removes.length && `REMOVE ${removes.join(', ')}`,
    ]
      .filter(Boolean)
      .join(' ')
    if (!expr) return
    const values = Object.fromEntries(kept.map(f => [`:${f}`, patch[f]]))
    const item = await this.t.update(P.threadSettings, sk(thread), {
      expr,
      ...(kept.length ? { values } : {}),
    })
    if (item && FIELDS.every(f => item[f] === undefined))
      await this.t.delete(
        P.threadSettings,
        sk(thread),
        FIELDS.map(f => `attribute_not_exists(${f})`).join(' AND '),
      )
  }
}
