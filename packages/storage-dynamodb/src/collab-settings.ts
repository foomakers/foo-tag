import {
  type Effort,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
  threadSettingsPatchSchema,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const FIELDS = ['model', 'effort', 'connectors', 'repo', 'environmentId'] as const
const sk = (t: ThreadKey): string => `${t.teamId}#${t.channelId}#${t.threadTs}`

export class DynamoThreadSettings implements ThreadSettingsStore {
  constructor(private readonly t: Table) {}

  async getThreadSettings(thread: ThreadKey): Promise<ThreadSettings> {
    const i = await this.t.get(P.threadSettings, sk(thread))
    if (!i) return {}
    const { model, effort, connectors, repo, repoLocked, environmentId } = i
    const out: ThreadSettings = {}
    if (typeof model === 'string') out.model = model
    if (typeof effort === 'string') out.effort = effort as Effort
    if (Array.isArray(connectors)) out.connectors = connectors as string[]
    if (typeof repo === 'string') out.repo = repo
    if (repoLocked) out.repoLocked = true
    if (typeof environmentId === 'string') out.environmentId = environmentId
    return out
  }

  async setThreadSettings(
    thread: ThreadKey,
    patch: Parameters<ThreadSettingsStore['setThreadSettings']>[1],
  ): Promise<boolean> {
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
    if (!expr) return true
    const values = Object.fromEntries(kept.map(f => [`:${f}`, patch[f]]))
    const item = await this.t.update(P.threadSettings, sk(thread), {
      expr,
      ...(kept.length ? { values } : {}),
      ...('repo' in patch ? { cond: 'attribute_not_exists(repoLocked)' } : {}),
    })
    if (!item) return false
    if (FIELDS.every(f => item[f] === undefined))
      await this.t.delete(
        P.threadSettings,
        sk(thread),
        FIELDS.map(f => `attribute_not_exists(${f})`).join(' AND '),
      )
    return true
  }

  async lockRepository(thread: ThreadKey, repo: string): Promise<void> {
    await this.t.update(P.threadSettings, sk(thread), {
      expr: 'SET repo = :repo, repoLocked = :locked',
      cond: 'attribute_not_exists(repoLocked)',
      values: { ':repo': repo, ':locked': true },
    })
  }
}
