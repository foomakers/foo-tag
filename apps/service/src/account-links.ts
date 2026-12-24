import { completeLink, presentLinkFailed } from '@learnn/collaboration'
import type { IdentityLinkStore, Question } from '@learnn/shared'

/** Click side of the link confirmation: links on Confirm and tells the thread; never throws. */
export function linkClick(o: {
  store: Pick<IdentityLinkStore, 'takeRedeemed' | 'link'>
  publish: (q: Question, text: string) => Promise<void>
  onError: (error: unknown) => void
}) {
  return async (q: Question): Promise<void> => {
    const text = await completeLink(o.store, q, Date.now()).catch(error => {
      o.onError(error)
      return presentLinkFailed()
    })
    await o.publish(q, text).catch(o.onError)
  }
}
