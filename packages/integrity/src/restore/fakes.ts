import { writeFileSync } from 'node:fs'
import type { ReplicaPoint, ReplicaPort } from './port.js'
import { openDb } from '@learnn/storage-sqlite'

/** In-memory replica: `fetch` writes a real SQLite file seeded with `rows`. */
export class FakeReplica implements ReplicaPort {
  readonly fetched: string[] = []
  constructor(
    private readonly state: {
      points: readonly ReplicaPoint[]
      rows?: readonly string[]
      listError?: Error
      /** Make `fetch` leave a partial file behind and throw (crash mid-restore). */
      crashMidFetch?: boolean
      /** Make `fetch` write bytes that are not a SQLite database. */
      corrupt?: boolean
    },
  ) {}

  async points(): Promise<readonly ReplicaPoint[]> {
    if (this.state.listError) throw this.state.listError
    return this.state.points
  }

  async fetch(point: ReplicaPoint, targetPath: string): Promise<void> {
    this.fetched.push(point.id)
    if (this.state.corrupt) return writeFileSync(targetPath, 'not a database')
    if (this.state.crashMidFetch) {
      writeFileSync(targetPath, 'partial')
      throw new Error('connection reset')
    }
    const db = openDb(targetPath)
    db.exec('CREATE TABLE t (v TEXT)')
    for (const v of this.state.rows ?? []) db.prepare('INSERT INTO t VALUES (?)').run(v)
    db.close()
  }
}
