import {
  UNAVAILABLE,
  type PilotStore,
  type SessionReads,
  type SessionStore,
  type ThreadRun,
  type ThreadRunStore,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'
import { admissionStore } from './session-admission.js'
import { budgetStore } from './session-budget.js'

const once = async (t: Table, pk: string, sk: string): Promise<void> => {
  await t.put({ pk, sk }, 'attribute_not_exists(pk)')
}

const pilot = (t: Table): PilotStore => {
  const count = async (pk: string): Promise<number> => (await t.query(pk)).length
  return {
    completeJob: jobId => once(t, P.pilotJobs, jobId),
    useSkill: (repo, skill) => once(t, P.pilotSkills, `${repo}#${skill}`),
    mention: eventId => once(t, P.pilotMentions, eventId),
    answered: async eventId => {
      if (await t.get(P.pilotMentions, eventId)) await once(t, P.pilotAnswers, eventId)
    },
    pilotCounts: async () => ({
      jobs: await count(P.pilotJobs),
      skills: await count(P.pilotSkills),
      answers: await count(P.pilotAnswers),
      mentions: await count(P.pilotMentions),
    }),
    captureTiming: async (correlation, kind, startedMs, observedMs) => {
      await t.put(
        { pk: P.timings, sk: `${correlation}#${kind}`, kind, ms: observedMs - startedMs },
        'attribute_not_exists(pk)',
      )
    },
    timings: async () =>
      (await t.query(P.timings)).map(i => ({
        kind: i['kind'] as 'reaction' | 'progress' | 'ready',
        ms: i['ms'] as number,
      })),
  }
}

const DAY_SECONDS = 24 * 60 * 60

const threadRuns = (t: Table): ThreadRunStore => ({
  /** `ttl` (epoch seconds) lets DynamoDB clean up a run whose end was never recorded. */
  putThreadRun: async run => {
    const ttl = Math.ceil(Date.parse(run.at) / 1000) + DAY_SECONDS
    await t.put({ pk: P.threadRuns, sk: run.id, ...run, ttl })
  },
  endThreadRun: async id => {
    await t.delete(P.threadRuns, id)
  },
  threadRuns: async () => ({
    available: true,
    value: (await t.query(P.threadRuns)).map(
      ({ pk: _pk, sk: _sk, ttl: _ttl, ...run }) => run as unknown as ThreadRun,
    ),
  }),
})

/** The run ledger is not held in DynamoDB: run counts and consumption are unavailable. */
const reads = (t: Table): SessionReads => ({
  runCounts: async () => UNAVAILABLE,
  budgetConsumption: async () => UNAVAILABLE,
  activeSkillRuns: async () => ({
    available: true,
    value: ((await t.get(P.admission, 'status'))?.['activeSkills'] as number | undefined) ?? 0,
  }),
  queuedJobs: async includeStarting => ({
    available: true,
    value:
      (await t.query(P.queue)).length + (includeStarting ? (await t.query(P.starting)).length : 0),
  }),
})

/** DynamoDB implementation of the session ports. */
export const sessionStore = (t: Table): SessionStore => ({
  ...budgetStore(t),
  ...admissionStore(t),
  ...pilot(t),
  ...threadRuns(t),
  ...reads(t),
})
