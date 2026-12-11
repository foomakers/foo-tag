import { tableColumns, type Db } from '@learnn/shared'

export class PilotActivity {
  constructor(private readonly db: Db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pilot_jobs (job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pilot_skills (repo TEXT NOT NULL, skill TEXT NOT NULL, PRIMARY KEY(repo, skill));
      CREATE TABLE IF NOT EXISTS pilot_mentions (event_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pilot_answers (event_id TEXT PRIMARY KEY REFERENCES pilot_mentions(event_id));
    `)
  }

  completeJob(jobId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO pilot_jobs VALUES (?)').run(jobId)
  }

  useSkill(repo: string, skill: string): void {
    this.db.prepare('INSERT OR IGNORE INTO pilot_skills VALUES (?, ?)').run(repo, skill)
  }

  mention(eventId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO pilot_mentions VALUES (?)').run(eventId)
  }

  answered(eventId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO pilot_answers VALUES (?)').run(eventId)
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
