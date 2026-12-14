import type { AllowlistStore } from './allowlist.js'

export function authorize(
  store: Pick<AllowlistStore, 'isAllowed'>,
  channelId: string,
  slackUserId: string,
): boolean {
  return store.isAllowed(channelId, slackUserId)
}

export function isAdmin(
  store: Pick<AllowlistStore, 'isAdmin'>,
  channelId: string,
  slackUserId: string,
): boolean {
  return store.isAdmin(channelId, slackUserId)
}
