import { renderPilotKpis, KPI_UNAVAILABLE } from '../kpi/render.js'
import { presentUncertainOperations } from '@learnn/collaboration'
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
import {
  UNAVAILABLE,
  monthKey,
  type Readable,
  type UncertainRepositoryNotice,
} from '@learnn/shared'
import { bootstrapConfig, bootstrapDb } from '../bootstrap.js'
import type { CommandResult } from '../check.js'
import { renderChecks } from '../render.js'
import type { Deps } from '../probes.js'
import { readPorts, type ReadPorts } from '../ports.js'

const NA = 'not available'
const line = <T>(label: string, r: Readable<T>, fmt: (v: T) => string): string =>
  `${label}: ${r.available ? fmt(r.value) : NA}`

const age = (ms: number | null): string =>
  ms === null ? 'no backup yet' : `${Math.round(ms / 60000)} min`

async function budgetLines(store: ReadPorts['session'], now?: Date): Promise<string[]> {
  const ledger = await readBudgetLedger(store, now)
  if (!ledger.available)
    return [line('budget consumed', await readBudgetConsumption(store), v => `$${v.toFixed(2)}`)]
  const { usage, limits, blocks, providers } = ledger.value
  return [
    'budget consumed / limit (micro-dollars)',
    ...usage.map(
      ({ scope, key, used }) => `${scope} ${key}: ${used} / ${limits[scope] ?? 'unlimited'}`,
    ),
    ...providers.map(
      ({ provider, used, cap }) =>
        `month ${monthKey(now ?? new Date())} ${provider}: ${used} / ${cap ?? 'unlimited'}`,
    ),
    ...blocks.map(({ scope, reason }) => `budget block ${scope}: ${reason}`),
  ]
}

/** Integrity reads for `status`; the DB backup age is only read when no live replica reports one. */
async function readIntegrity(
  store: ReadPorts['integrity'],
  now: Date | undefined,
  readBackupAge: boolean,
  connectors: Deps['connectors'],
) {
  const list = await readUncertainOperationList(store)
  return {
    count: await readUncertainOperations(store),
    listLines:
      list.available && list.value.length > 0
        ? [
            plainText(
              presentUncertainOperations(
                list.value.map(o => ({
                  ...o,
                  unverifiable: connectors?.(o.type)?.unverifiable === true,
                })),
              ),
            ),
          ]
        : [],
    lastBackupAge: readBackupAge ? await readLastBackupAgeMs(store, now) : UNAVAILABLE,
  }
}

/** App refusals claimed but never confirmed delivered; ids only, no message text or author. */
function noticeLines(list: Readable<UncertainRepositoryNotice[]>): string[] {
  return [
    line('uncertain App refusals', list, n => String(n.length)),
    ...(list.available
      ? list.value.map(
          n =>
            `• channel ${n.channelId}, thread ${n.threadTs}, event ${n.eventId}, claimed ${n.claimedAt}`,
        )
      : []),
  ]
}

/** `agent status`: read-only metrics from the DB; a missing read-model prints "not available". */
export async function status(
  deps: Pick<Deps, 'env' | 'now' | 'connectors'>,
  /** Age from the live replica; absent when no replica is configured (falls back to the DB). */
  replicaAge?: Readable<number | null>,
): Promise<CommandResult> {
  const { value: config, check } = bootstrapConfig(deps.env)
  if (!config) return { output: renderChecks([check]), code: 1 }
  const { value: db, check: dbCheck } = bootstrapDb(config.dbPath)
  if (!db) return { output: [renderChecks([dbCheck]), KPI_UNAVAILABLE].join('\n'), code: 1 }
  try {
    const ports = readPorts(db)
    const integrity = await readIntegrity(ports.integrity, deps.now, !replicaAge, deps.connectors)
    const reads = ports.session
    const runs = await readRunCounts(reads)
    const active = await readActiveSkillRuns(reads)
    const queued = await readQueuedJobs(reads)
    const conns = await ports.connectors.states()
    const connLines = !conns.available
      ? [`connector: ${NA}`]
      : conns.value.map(
          c =>
            `connector ${c.connector}: ${c.status === 'unavailable' ? `unavailable (${c.reason ?? 'unknown'})` : 'available'}, queued: ${c.queued}, blocked: ${c.blocked}`,
        )
    const output = [
      line('queue depth', await ports.collaboration.queueDepth(), String),
      active.available
        ? line('active runs', active, String)
        : line('active runs', runs, r => String(r.active)),
      line('queued runs', queued, String),
      line('blocked runs', runs, r => String(r.blocked)),
      line('uncertain operations', integrity.count, String),
      ...integrity.listLines,
      ...noticeLines(await ports.collaboration.uncertainRepositoryNotices()),
      ...(await budgetLines(reads, deps.now)),
      replicaAge
        ? replicaAge.available
          ? `last backup age: ${age(replicaAge.value)}`
          : 'last backup age: replica unreachable'
        : line('last backup age', integrity.lastBackupAge, age),
      ...connLines,
      await renderPilotKpis(ports),
    ].join('\n')
    return { output, code: 0 }
  } finally {
    db.close()
  }
}
