import { presentBudgetBlock } from '@learnn/collaboration'
import type { SlackPublisher } from '@learnn/slack'
import type { BudgetBlock } from './index.js'

/** `onBlock` handler: posts the budget block message in the run's Slack thread. */
export function budgetBlockNotifier(
  publisher: SlackPublisher,
  thread: { readonly channelId: string; readonly threadTs: string },
): (block: BudgetBlock) => void {
  return block => {
    void publisher
      .publishInThread({ ...thread, text: presentBudgetBlock(block) })
      .catch(() => undefined)
  }
}
