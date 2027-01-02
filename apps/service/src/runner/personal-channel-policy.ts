import { providerName, type PersonalProvider } from './personal-request.js'

export const personalChannelsSetting = 'PERSONAL_SUBSCRIPTION_CHANNELS'
export const personalSubscriptionsEnabledSetting = 'PERSONAL_SUBSCRIPTIONS_ENABLED'
const id = /^[A-Za-z0-9_.:-]{1,128}$/

const identifier = (value: unknown): value is string => typeof value === 'string' && id.test(value)

function parseEntry(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('Personal channel policy refused')
  const { teamId, channelId, providers } = value as Record<string, unknown>
  if (
    Object.keys(value).length !== 3 ||
    !identifier(teamId) ||
    !identifier(channelId) ||
    !Array.isArray(providers) ||
    !providers.every(providerName) ||
    new Set(providers).size !== providers.length
  )
    throw Error('Personal channel policy refused')
  return { teamId, channelId, providers }
}

const key = (teamId: string, channelId: string) => JSON.stringify([teamId, channelId])

/** Trusted deployment setting shared by the worker and root runner. Empty provider lists still seal the channel. */
export function personalChannelPolicy(settings: NodeJS.ProcessEnv) {
  const raw = settings[personalChannelsSetting]
  const enabled = settings[personalSubscriptionsEnabledSetting] === 'true'
  const codexApproved = identifier(settings['PERSONAL_SUBSCRIPTION_CODEX_APPROVAL'])
  const channels = new Map<string, Set<PersonalProvider>>()
  const channelIds = new Set<string>()
  if (raw !== undefined) {
    let entries: unknown
    try {
      if (raw.length <= 32768) entries = JSON.parse(raw)
    } catch {
      throw Error('Personal channel policy refused')
    }
    if (!Array.isArray(entries)) throw Error('Personal channel policy refused')
    for (const value of entries) {
      const entry = parseEntry(value)
      const channel = key(entry.teamId, entry.channelId)
      if (channels.has(channel)) throw Error('Personal channel policy refused')
      channels.set(channel, new Set(entry.providers))
      channelIds.add(entry.channelId)
    }
  }
  return {
    exclusive: (teamId: string, channelId: string) =>
      teamId ? channels.has(key(teamId, channelId)) : channelIds.has(channelId),
    approved: (provider: PersonalProvider, teamId: string, channelId: string) =>
      enabled &&
      (provider === 'claude-code' || codexApproved) &&
      channels.get(key(teamId, channelId))?.has(provider) === true,
  }
}
