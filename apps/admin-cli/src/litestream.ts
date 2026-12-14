import type { ReplicaPoint, ReplicaPort } from '@learnn/integrity'

export type Exec = (args: readonly string[]) => Promise<string>

/**
 * `ReplicaPort` over the host `litestream` binary. Credentials stay in the config/env
 * file the binary reads; nothing secret passes through here.
 */
export function litestreamReplica(opts: {
  readonly config: string
  readonly dbPath: string
  readonly exec: Exec
}): ReplicaPort {
  const { config, dbPath, exec } = opts
  return {
    async points(): Promise<readonly ReplicaPoint[]> {
      const out = await exec(['generations', '-config', config, dbPath])
      // Columns: name generation lag start end. A generation's `end` is its last write.
      return out
        .split('\n')
        .slice(1)
        .map(row => row.trim().split(/\s+/))
        .filter(cols => cols.length >= 5)
        .map(cols => ({ id: cols[1]!, at: new Date(cols[cols.length - 1]!) }))
    },
    async fetch(point, targetPath) {
      await exec(['restore', '-config', config, '-generation', point.id, '-o', targetPath, dbPath])
    },
  }
}
