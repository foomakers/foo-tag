import { bootstrapConfig, bootstrapDb, migrationsCurrent } from '../bootstrap.js'
import type { CommandResult } from '../check.js'
import { bindingListing, reachability, type Deps } from '../probes.js'
import { runChecks } from '../render.js'

/** `agent doctor`: non-destructive config, DB and reachability checks; CI-usable exit code. */
export async function doctor(deps: Deps): Promise<CommandResult> {
  const { value: config, check } = bootstrapConfig(deps.env)
  if (!config) return runChecks([check])
  const { value: db, check: dbCheck } = bootstrapDb(config.dbPath)
  try {
    const checks = [check, dbCheck]
    if (db) checks.push(migrationsCurrent(db))
    const [slack, connectors, storage] = await reachability(config, deps)
    return runChecks([...checks, bindingListing(config), slack, ...connectors, storage])
  } finally {
    db?.close()
  }
}
