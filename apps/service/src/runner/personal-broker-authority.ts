import type { PersonalMemberStores } from '@learnn/collaboration'
import { samePersonalRun, type PersonalRunOwner } from '@learnn/execution'
import { scopeOf, type PersonalRequest } from './personal-request.js'

type Check = () => Promise<boolean>
interface Entry {
  readonly request: PersonalRequest
  readonly check: Check
}
export function ownerOf(request: PersonalRequest): PersonalRunOwner {
  const scope = scopeOf(request)
  return {
    teamId: scope.user.teamId,
    userId: scope.user.userId,
    accountId: scope.accountId,
    channelId: scope.channelId,
    provider: scope.provider,
    runId: scope.runId,
  }
}
/** Non-root broker gets only live yes/no from its authenticated control-plane connection. */
export class PersonalBrokerAuthority {
  private readonly entries = new Map<string, Entry>()
  register(request: PersonalRequest, check: Check) {
    if (this.entries.has(request.id)) return undefined
    const entry = {
      request: Object.freeze({ ...request, personal: Object.freeze({ ...request.personal }) }),
      check,
    }
    this.entries.set(request.id, entry)
    return () => {
      if (this.entries.get(request.id) === entry) this.entries.delete(request.id)
    }
  }
  async admit(request: PersonalRequest) {
    const entry = this.entries.get(request.id)
    if (!entry || JSON.stringify(entry.request) !== JSON.stringify(request)) return false
    return (await entry.check().catch(() => false)) && this.entries.get(request.id) === entry
  }
  async approveOwner(owner: PersonalRunOwner) {
    const entry = this.entries.get(owner.runId)
    return (
      !!entry &&
      samePersonalRun(ownerOf(entry.request), owner) &&
      (await entry.check().catch(() => false)) &&
      this.entries.get(owner.runId) === entry
    )
  }
  private async matching(predicate: (request: PersonalRequest) => boolean) {
    const candidates = [...this.entries.values()].filter(entry => predicate(entry.request))
    const verified = await Promise.all(
      candidates.map(async entry =>
        (await entry.check().catch(() => false)) && this.entries.get(entry.request.id) === entry
          ? entry.request
          : undefined,
      ),
    )
    return verified.filter((value): value is PersonalRequest => value !== undefined)
  }
  private async linked(teamId: string, userId: string) {
    const result = await this.matching(r => r.teamId === teamId && r.personal.userId === userId)
    const first = result[0]?.personal
    if (
      !first ||
      result.some(
        r => r.personal.accountId !== first.accountId || r.personal.generation !== first.generation,
      )
    )
      return undefined
    return first
  }
  private async account(teamId: string, accountId: string) {
    const result = await this.matching(
      r => r.teamId === teamId && r.personal.accountId === accountId,
    )
    const first = result[0]?.personal
    if (!first || result.some(r => r.personal.userId !== first.userId)) return undefined
    return { teamId, userId: first.userId }
  }
  readonly stores: PersonalMemberStores = {
    allowlist: {
      isAllowed: async (channelId, userId) =>
        (
          await this.matching(
            r => r.personal.channelId === channelId && r.personal.userId === userId,
          )
        ).length > 0,
    },
    identityLinks: {
      findByChatUser: async ({ teamId, userId }) => {
        const member = await this.linked(teamId, userId)
        return member
          ? { generation: member.generation, account: { id: member.accountId, email: '' } }
          : { generation: 0 }
      },
      findByAccount: (teamId, accountId) => this.account(teamId, accountId),
    },
  }
}
