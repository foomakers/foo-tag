import type { AllowlistStore } from '@learnn/shared'

export function authorize(
  store: Pick<AllowlistStore, 'isAllowed'>,
  channelId: string,
  slackUserId: string,
): Promise<boolean> {
  return store.isAllowed(channelId, slackUserId)
}

export function isAdmin(
  store: Pick<AllowlistStore, 'isAdmin'>,
  channelId: string,
  slackUserId: string,
): Promise<boolean> {
  return store.isAdmin(channelId, slackUserId)
}
