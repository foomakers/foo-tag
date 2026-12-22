import { type Logger } from '@learnn/shared'
import { tableColumns, type Db } from '@learnn/storage-sqlite'

export class PilotActivity {
  constructor(
    private readonly db: Db,
    private readonly logger?: Logger,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pilot_jobs (job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pilot_skills (repo TEXT NOT NULL, skill TEXT NOT NULL, PRIMARY KEY(repo, skill));
      CREATE TABLE IF NOT EXISTS pilot_mentions (event_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pilot_answers (event_id TEXT PRIMARY KEY REFERENCES pilot_mentions(event_id));
    `)
  }

  completeJob(jobId: string): void {
    this.insert('INSERT OR IGNORE INTO pilot_jobs (job_id) VALUES (?)', jobId)
  }

  useSkill(repo: string, skill: string): void {
    this.insert('INSERT OR IGNORE INTO pilot_skills (repo, skill) VALUES (?, ?)', repo, skill)
  }

  mention(eventId: string): void {
    this.insert('INSERT OR IGNORE INTO pilot_mentions (event_id) VALUES (?)', eventId)
  }

  answered(eventId: string): void {
    this.insert(
      'INSERT OR IGNORE INTO pilot_answers (event_id) SELECT event_id FROM pilot_mentions WHERE event_id = ?',
      eventId,
    )
  }

  private insert(sql: string, ...values: string[]): void {
    try {
      this.db.prepare(sql).run(...values)
    } catch {
      this.logger?.warn(
        { event: 'pilot.activity.unavailable' },
        'pilot activity could not be recorded',
      )
    }
  }
}

export function readPilotActivity(db: Db) {
  function count(table: string, key: string): number {
    if (!tableColumns(db, table).length) return 0
    return db.prepare(`SELECT COUNT(${key}) FROM ${table}`).pluck().get() as number
  }
  return {
    jobs: count('pilot_jobs', 'job_id'),
    skills: count('pilot_skills', 'skill'),
    answers: count('pilot_answers', 'event_id'),
    mentions: count('pilot_mentions', 'event_id'),
  }
}
