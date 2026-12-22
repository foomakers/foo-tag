import { readCollaborativeRefinements } from '@learnn/collaboration'
import { readPilotActivity, readTimings, type TimingKind } from '@learnn/session'
import { type Db } from '@learnn/storage-sqlite'

export function aggregate(db: Db) {
  const { jobs, skills, mentions, answers } = readPilotActivity(db)
  const samples = readTimings(db)
  function percentile(kind: TimingKind) {
    const values = samples
      .filter(row => row.kind === kind)
      .map(row => row.ms)
      .sort((a, b) => a - b)
    const n = values.length
    return { n, ms: values[Math.ceil(n * 0.95) - 1] ?? null, low: n > 0 && n < 5 }
  }
  return {
    jobs,
    skills,
    mentions,
    triagePercent: mentions ? (100 * answers) / mentions : null,
    refinements: readCollaborativeRefinements(db),
    latency: {
      reaction: percentile('reaction'),
      progress: percentile('progress'),
      ready: percentile('ready'),
    },
  }
}
