import { renderPilotKpis, KPI_UNAVAILABLE } from '../kpi/render.js'
import { presentUncertainOperations } from '@learnn/collaboration'
import { plainText } from '@learnn/shared'
import {
  readLastBackupAgeMs,
  readReplicaAgeMs,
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
import { bootstrapConfig, dynamoFailure } from '../bootstrap.js'
import type { CommandResult } from '../check.js'
import { renderChecks } from '../render.js'
import type { Deps } from '../probes.js'
import { openStore, storeKind, type ReadPorts, type Store } from '../ports.js'
import { operationConnectors } from '../op/connectors.js'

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
  store: Store,
  readBackupAge: boolean,
  { env, now, connectors }: Pick<Deps, 'env' | 'now' | 'connectors'>,
) {
  const { integrity, listConnectorDefinitions } = store
  const list = await readUncertainOperationList(integrity)
  const connectorFor =
    list.available && list.value.length > 0 && listConnectorDefinitions
      ? operationConnectors(env, globalThis.fetch, await listConnectorDefinitions())
      : connectors
  return {
    count: await readUncertainOperations(integrity),
    listLines:
      list.available && list.value.length > 0
        ? [
            plainText(
              presentUncertainOperations(
                list.value.map(o => {
                  const connector = connectorFor?.(o.type)
                  return {
                    ...o,
                    keyed: o.keyed && (!listConnectorDefinitions || !connector?.keyless),
                    unverifiable: connector?.unverifiable === true,
                    connectorUnavailable: Boolean(
                      listConnectorDefinitions && (!connector || connector.keyMissing),
                    ),
                  }
                }),
              ),
            ),
          ]
        : [],
    lastBackupAge: readBackupAge ? await readLastBackupAgeMs(integrity, now) : UNAVAILABLE,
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

async function renderStatus(
  ports: Store,
  deps: Pick<Deps, 'env' | 'now' | 'connectors'>,
  replicaAge: Readable<number | null> | undefined,
): Promise<string> {
  const integrity = await readIntegrity(ports, !replicaAge, deps)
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
  return [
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
}

/** `agent status`: read-only metrics from the DB; a missing read-model prints "not available". */
export async function status(
  deps: Pick<Deps, 'env' | 'now' | 'connectors' | 'replica'>,
): Promise<CommandResult> {
  const kind = storeKind(deps.env)
  if (typeof kind !== 'string') return { output: renderChecks([kind]), code: 1 }
  const replicaAge =
    kind === 'sqlite' && deps.replica ? await readReplicaAgeMs(deps.replica, deps.now) : undefined
  if (kind === 'sqlite') {
    const { value: config, check } = bootstrapConfig(deps.env)
    if (!config) return { output: renderChecks([check]), code: 1 }
  }
  const { value: ports, check } = await openStore(deps.env)
  if (!ports) return { output: [renderChecks([check]), KPI_UNAVAILABLE].join('\n'), code: 1 }
  try {
    return { output: await renderStatus(ports, deps, replicaAge), code: 0 }
  } catch (error) {
    if (kind === 'sqlite') throw error
    return { output: renderChecks([dynamoFailure(error)]), code: 1 }
  } finally {
    ports.close()
  }
}
