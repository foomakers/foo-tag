import type {
  CollaborationReads,
  CollaborationStore,
  InputTrace,
  PublishLedger,
  ThreadKey,
  UncertainRepositoryNotice,
} from '@learnn/shared'
import type { Item, Table } from './client.js'
import { DynamoAllowlistStore } from './collab-allowlist.js'
import { isInput } from './collab-claims.js'
import { DynamoConsoleIdentity } from './collab-console.js'
import { DynamoIdentityLinks } from './collab-identity-links.js'
import { DynamoInputStore, inputSk, isUncertainNotice } from './collab-inputs.js'
import { DynamoPendingInputs } from './collab-pending.js'
import { DynamoQuestions } from './collab-questions.js'
import { DynamoOrgRoles } from './collab-org-roles.js'
import { DynamoThreadSettings } from './collab-settings.js'
import { P } from './keys.js'

/** Authors of a thread across registered and queued inputs; more than one ⇒ collaborative. */
async function participants(t: Table, thread: ThreadKey): Promise<Set<string>> {
  const authors = new Set<string>()
  for (const i of await t.query(P.inputs))
    if (
      i['teamId'] === thread.teamId &&
      i['channelId'] === thread.channelId &&
      i['threadTs'] === thread.threadTs &&
      i['authorId']
    )
      authors.add(i['authorId'] as string)
  const prefix = `${thread.teamId}#${thread.channelId}#${thread.threadTs}#`
  for (const p of await t.query(P.participants, prefix)) authors.add(p.sk.slice(prefix.length))
  return authors
}

export class DynamoPublishLedger implements PublishLedger {
  constructor(private readonly t: Table) {}

  has = async (runId: string): Promise<boolean> =>
    (await this.t.get(P.published, runId)) !== undefined

  async record(runId: string, refinement?: ThreadKey): Promise<void> {
    const isNew = await this.t.put({ pk: P.published, sk: runId }, 'attribute_not_exists(pk)')
    if (!isNew || !refinement) return
    try {
      if ((await participants(this.t, refinement)).size > 1)
        await this.t.put({
          pk: P.collaborative,
          sk: `${refinement.teamId}#${refinement.channelId}#${refinement.threadTs}`,
        })
    } catch {
      // The publication stands; the measurement is best effort.
    }
  }
}

/** What `inputTraces` reads; the console role may read no other attribute of an input. */
const TRACE_ATTRIBUTES = [
  'teamId',
  'channelId',
  'eventId',
  'threadTs',
  'authorId',
  'eventTs',
  'state',
  'consumedAt',
  'revokedAt',
  'passive',
]

const toTrace = (i: Item, leased: Set<string>): InputTrace => ({
  teamId: i['teamId'] as string,
  channelId: i['channelId'] as string,
  eventId: i['eventId'] as string,
  threadTs: i['threadTs'] as string,
  ...(i['authorId'] === undefined ? {} : { authorId: i['authorId'] as string }),
  ...(i['eventTs'] === '' ? {} : { eventTs: i['eventTs'] as string }),
  state:
    i['state'] === 'pending' && leased.has(inputSk(i))
      ? 'leased'
      : (i['state'] as InputTrace['state']),
  ...(i['consumedAt'] === undefined ? {} : { consumedAt: i['consumedAt'] as string }),
})

const reads = (t: Table): CollaborationReads => ({
  queueDepth: async () => ({
    available: true,
    value: (await t.query(P.inputs)).filter(i => i['handled'] === false).length,
  }),
  inputTraces: async () => {
    const items = await t.query(P.inputs, '', TRACE_ATTRIBUTES)
    const leased = new Set(items.filter(i => i['state'] === 'claim').map(inputSk))
    return {
      available: true,
      value: items
        .filter(i => isInput(i) && i['revokedAt'] === undefined && i['passive'] !== true)
        .map(i => toTrace(i, leased)),
    }
  },
  collaborativeRefinements: async () => (await t.query(P.collaborative)).length,
  uncertainRepositoryNotices: async () => ({
    available: true,
    value: (await t.query(P.inputs))
      .filter(isUncertainNotice)
      .map(
        (i): UncertainRepositoryNotice => ({
          teamId: i['teamId'] as string,
          channelId: i['channelId'] as string,
          threadTs: i['threadTs'] as string,
          eventId: i['eventId'] as string,
          claimedAt: i['repositoryNoticeClaimedAt'] as string,
        }),
      )
      .sort((a, b) => a.claimedAt.localeCompare(b.claimedAt, 'en')),
  }),
})

export const collaborationStore = (t: Table): CollaborationStore => ({
  inputs: new DynamoInputStore(t),
  pendingInputs: new DynamoPendingInputs(t),
  allowlist: new DynamoAllowlistStore(t),
  questions: new DynamoQuestions(t),
  publishLedger: new DynamoPublishLedger(t),
  consoleIdentity: new DynamoConsoleIdentity(t),
  identityLinks: new DynamoIdentityLinks(t),
  orgRoles: new DynamoOrgRoles(t),
  reads: reads(t),
  threadSettings: new DynamoThreadSettings(t),
})
