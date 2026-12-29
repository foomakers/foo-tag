import {
  type AgentId,
  type Effort,
  type SandboxLock,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
  lockedFields,
  threadSettingsPatchSchema,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const FIELDS = ['model', 'effort', 'connectors', 'repo', 'environmentId'] as const
const CAN_TUNE = '(attribute_not_exists(lockedAgent) OR lockedAgent IN (:pi, :claude))'
/** The condition under which each field may still change. */
const UNLOCKED: Partial<Record<(typeof FIELDS)[number], string>> = {
  repo: 'attribute_not_exists(repoLocked)',
  environmentId: 'attribute_not_exists(lockedAgent)',
  model: CAN_TUNE,
  effort: CAN_TUNE,
}
const sk = (t: ThreadKey): string => `${t.teamId}#${t.channelId}#${t.threadTs}`

export class DynamoThreadSettings implements ThreadSettingsStore {
  constructor(private readonly t: Table) {}

  async getThreadSettings(thread: ThreadKey): Promise<ThreadSettings> {
    const i = await this.t.get(P.threadSettings, sk(thread))
    if (!i) return {}
    const { model, effort, connectors, repo, repoLocked, environmentId, lockedAgent } = i
    const out: ThreadSettings = {}
    if (typeof model === 'string') out.model = model
    if (typeof effort === 'string') out.effort = effort as Effort
    if (Array.isArray(connectors)) out.connectors = connectors as string[]
    if (typeof repo === 'string') out.repo = repo
    if (repoLocked) out.repoLocked = true
    if (typeof environmentId === 'string') out.environmentId = environmentId
    if (typeof lockedAgent === 'string') out.lockedAgent = lockedAgent as AgentId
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
    const cond = [...new Set(fields.flatMap(f => UNLOCKED[f] ?? []))].join(' AND ')
    const values = {
      ...Object.fromEntries(kept.map(f => [`:${f}`, patch[f]])),
      ...(cond.includes(CAN_TUNE) && { ':pi': 'pi', ':claude': 'claude-code' }),
    }
    const item = await this.t.update(P.threadSettings, sk(thread), {
      expr,
      ...(Object.keys(values).length ? { values } : {}),
      ...(cond && { cond }),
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

  async lockSandbox(
    thread: ThreadKey,
    { agent, environmentId, model, effort }: SandboxLock,
  ): Promise<ThreadSettings> {
    const fixed = lockedFields(agent).includes('model')
    const sets = ['lockedAgent = :agent', 'environmentId = :environmentId']
    if (fixed) sets.push('model = :model')
    if (fixed && effort) sets.push('effort = :effort')
    await this.t.update(P.threadSettings, sk(thread), {
      expr: `SET ${sets.join(', ')}${fixed && !effort ? ' REMOVE effort' : ''}`,
      cond: 'attribute_not_exists(lockedAgent)',
      values: {
        ':agent': agent,
        ':environmentId': environmentId,
        ...(fixed && { ':model': model, ...(effort && { ':effort': effort }) }),
      },
    })
    return this.getThreadSettings(thread)
  }
}
