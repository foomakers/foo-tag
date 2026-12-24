import {
  completeLink,
  completeUnlink,
  presentLinkFailed,
  presentUnlinkFailed,
  UNLINK_ACTION,
} from '@learnn/collaboration'
import type { IdentityLinkStore, Question } from '@learnn/shared'

/** Click side of the link and unlink confirmations: acts on Confirm and tells the thread; never throws. */
export function linkClick(o: {
  store: Pick<IdentityLinkStore, 'takeRedeemed' | 'link' | 'unlink'>
  publish: (q: Question, text: string) => Promise<void>
  onError: (error: unknown) => void
}) {
  return async (q: Question): Promise<void> => {
    const unlinking = q.action === UNLINK_ACTION
    const done = unlinking ? completeUnlink(o.store, q) : completeLink(o.store, q, Date.now())
    const text = await done.catch(error => {
      o.onError(error)
      return unlinking ? presentUnlinkFailed() : presentLinkFailed()
    })
    await o.publish(q, text).catch(o.onError)
  }
}
