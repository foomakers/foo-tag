import { readFile } from 'node:fs/promises'
import { verifiedPersonalMember } from '@learnn/collaboration'
import { openDbReadOnly, memberIdentityReads } from '@learnn/storage-sqlite'
import { parseMemberPolicy } from './member-session-policy.js'

/** Trusted identity administrator on the existing SQLite deployment. No migrations or provider calls. */
export async function provisionMemberPolicy(database: string, template: string) {
  const policy = parseMemberPolicy(JSON.parse(await readFile(template, 'utf8')))
  const { identity } = policy
  const db = openDbReadOnly(database)
  try {
    const generation = await verifiedPersonalMember(memberIdentityReads(db), {
      user: { teamId: identity.teamId, userId: identity.userId },
      channelId: identity.channelId,
      accountId: identity.accountId,
    })
    if (generation === undefined) throw Error('Member identity not verified')
    return { ...policy, identity: { ...identity, generation } }
  } finally {
    db.close()
  }
}
