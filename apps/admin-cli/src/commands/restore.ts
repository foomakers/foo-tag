import { restoreFromReplica } from '@learnn/integrity'
import { verifySqliteDatabase } from '@learnn/storage-sqlite'
import { bootstrapConfig, bootstrapDb } from '../bootstrap.js'
import type { CommandResult } from '../check.js'
import type { Deps } from '../probes.js'
import { renderChecks } from '../render.js'

const RTO_MS = 4 * 3600_000

/** `agent restore`: rebuild the DB on an empty host from the replica; thin over `integrity`. */
export async function restore(deps: Deps): Promise<CommandResult> {
  const { value: config, check } = bootstrapConfig(deps.env)
  if (!config) return { output: renderChecks([check]), code: 1 }
  if (!deps.replica)
    return {
      output: 'restore unavailable: set LITESTREAM_CONFIG to the Litestream config file',
      code: 1,
    }
  const out = await restoreFromReplica(
    {
      port: deps.replica,
      verifyDatabase: verifySqliteDatabase,
      ...(deps.clock ? { now: deps.clock } : {}),
    },
    config.dbPath,
  )
  if (!out.restored) return { output: `restore failed: ${out.reason}`, code: 1 }
  const { value: db, check: dbCheck } = bootstrapDb(config.dbPath)
  if (!db) return { output: `restore incomplete: ${renderChecks([dbCheck])}`, code: 1 }
  db.close()
  const met = out.elapsedMs <= RTO_MS
  return {
    output: [
      `restored from ${out.point.id} (replica at ${out.point.at.toISOString()})`,
      `elapsed ${(out.elapsedMs / 1000).toFixed(1)} s; RTO 4 h: ${met ? 'met' : 'MISSED'}`,
      renderChecks([dbCheck]),
    ].join('\n'),
    code: met ? 0 : 1,
  }
}
