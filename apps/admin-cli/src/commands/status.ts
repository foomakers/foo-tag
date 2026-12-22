import { renderPilotKpis, KPI_UNAVAILABLE } from '../kpi/render.js'
import { readConnectorStates } from '@learnn/connectors'
import { presentUncertainOperations, readQueueDepth } from '@learnn/collaboration'
import { plainText } from '@learnn/shared'
import {
  readLastBackupAgeMs,
  readUncertainOperationList,
  readUncertainOperations,
} from '@learnn/integrity'
import {
  readActiveSkillRuns,
  readBudgetConsumption,
  readBudgetLedger,
  readQueuedJobs,
  readRunCounts,
} from '@learnn/session'
import type { Db, Readable } from '@learnn/shared'
import { bootstrapConfig, bootstrapDb } from '../bootstrap.js'
import type { CommandResult } from '../check.js'
import { renderChecks } from '../render.js'
import type { Deps } from '../probes.js'

const NA = 'not available'
const line = <T>(label: string, r: Readable<T>, fmt: (v: T) => string): string =>
  `${label}: ${r.available ? fmt(r.value) : NA}`

const age = (ms: number | null): string =>
  ms === null ? 'no backup yet' : `${Math.round(ms / 60000)} min`

function budgetLines(db: Db, now?: Date): string[] {
  const ledger = readBudgetLedger(db, now)
  if (!ledger.available)
    return [line('budget consumed', readBudgetConsumption(db), v => `$${v.toFixed(2)}`)]
  const { usage, limits, blocks } = ledger.value
  return [
    'budget consumed / limit (micro-dollars)',
    ...usage.map(
      ({ scope, key, used }) => `${scope} ${key}: ${used} / ${limits[scope] ?? 'unlimited'}`,
    ),
    ...blocks.map(({ scope, reason }) => `budget block ${scope}: ${reason}`),
  ]
}

function uncertainLines(db: Db): string[] {
  const list = readUncertainOperationList(db)
  return list.available && list.value.length > 0
    ? [plainText(presentUncertainOperations(list.value))]
    : []
}

/** `agent status`: read-only metrics from the DB; a missing read-model prints "not available". */
export function status(
  deps: Pick<Deps, 'env' | 'now'>,
  /** Age from the live replica; absent when no replica is configured (falls back to the DB). */
  replicaAge?: Readable<number | null>,
): CommandResult {
  const { value: config, check } = bootstrapConfig(deps.env)
  if (!config) return { output: renderChecks([check]), code: 1 }
  const { value: db, check: dbCheck } = bootstrapDb(config.dbPath)
  if (!db) return { output: [renderChecks([dbCheck]), KPI_UNAVAILABLE].join('\n'), code: 1 }
  try {
    const { runs, active, queued } = db.transaction(() => ({
      runs: readRunCounts(db),
      active: readActiveSkillRuns(db),
      queued: readQueuedJobs(db),
    }))()
    const conns = readConnectorStates(db)
    const connLines = !conns.available
      ? [`connector: ${NA}`]
      : conns.value.map(
          c =>
            `connector ${c.connector}: ${c.status === 'unavailable' ? `unavailable (${c.reason ?? 'unknown'})` : 'available'}, queued: ${c.queued}, blocked: ${c.blocked}`,
        )
    const output = [
      line('queue depth', readQueueDepth(db), String),
      active.available
        ? line('active runs', active, String)
        : line('active runs', runs, r => String(r.active)),
      line('queued runs', queued, String),
      line('blocked runs', runs, r => String(r.blocked)),
      line('uncertain operations', readUncertainOperations(db), String),
      ...uncertainLines(db),
      ...budgetLines(db, deps.now),
      replicaAge
        ? replicaAge.available
          ? `last backup age: ${age(replicaAge.value)}`
          : 'last backup age: replica unreachable'
        : line('last backup age', readLastBackupAgeMs(db, deps.now), age),
      ...connLines,
      renderPilotKpis(db),
    ].join('\n')
    return { output, code: 0 }
  } finally {
    db.close()
  }
}
