import { signedUrl, type IssueLinkDeps, type Requester } from './link-command.js'

export const isTuneCommand = (text: string): boolean => text.trim().toLowerCase() === 'tune'

/** A signed Tune link for this thread and chat user, usable until it expires; undefined when links are off. */
export async function issueTuneLink(
  { store, config, now = Date.now }: IssueLinkDeps,
  who: Requester,
): Promise<string | undefined> {
  if (!config) return undefined
  const { generation } = await store.findByChatUser({ teamId: who.teamId, userId: who.userId })
  return signedUrl(config, 'tune', now(), { ...who, generation, purpose: 'tune' })
}
