import { presentBudgetBlock } from '@learnn/collaboration'
import type { BudgetBlock } from './index.js'
import { type ConversationPublisher } from '@learnn/shared'

/** `onBlock` handler: posts the budget block message in the run's thread. */
export function budgetBlockNotifier(
  publisher: ConversationPublisher,
  thread: { readonly channelId: string; readonly threadTs: string },
): (block: BudgetBlock) => void {
  return block => {
    void publisher
      .publishInThread({ ...thread, text: presentBudgetBlock(block) })
      .catch(() => undefined)
  }
}
