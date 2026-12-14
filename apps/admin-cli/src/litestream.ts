import type { ReplicaPoint, ReplicaPort } from '@learnn/integrity'

export type Exec = (args: readonly string[]) => Promise<string>

/**
 * `ReplicaPort` over the host `litestream` v0.5 binary (`ltx` listing, `restore -txid`). Credentials stay in the config/env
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
      // L0 is pruned after compaction: list every level, keep only the newest txid.
      const out = await exec(['ltx', '-config', config, '-level', 'all', dbPath])
      // v0.5 columns: level min_txid max_txid size created. Header rows have no valid date.
      const all = out
        .split('\n')
        .map(row => row.trim().split(/\s+/))
        .filter(cols => cols.length >= 5)
        .map(cols => ({ id: cols[2]!, at: new Date(cols[cols.length - 1]!) }))
        .filter(p => !Number.isNaN(p.at.getTime()))
      // txids are fixed-width hex: lexicographic = numeric.
      const newest = all.reduce<ReplicaPoint | undefined>(
        (a, p) => (!a || p.id > a.id ? p : a),
        undefined,
      )
      return newest ? [newest] : []
    },
    async fetch(point, targetPath) {
      await exec(['restore', '-config', config, '-txid', point.id, '-o', targetPath, dbPath])
    },
  }
}
