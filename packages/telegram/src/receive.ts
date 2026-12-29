import {
  UnsentRefusal,
  retryRepositoryNotices,
  type AckFn,
  type ChannelChange,
  type ChannelMessage,
  type TelegramThreadStore,
} from '@learnn/shared'
import { toChannelChange, toChannelMessage } from './events.js'
import type { BotIdentity } from './mention.js'
import type { TgCallbackQuery, TgUpdate } from './types.js'

export interface UpdateHandlerDeps {
  bot: BotIdentity
  threads: TelegramThreadStore
  /** The core's entry for an addressed message; calls `ack` when the input is registered. */
  process: (message: ChannelMessage, ack: AckFn) => Promise<void>
  /** Edits of earlier messages; absent ⇒ ignored. */
  processChange?: (change: ChannelChange) => Promise<void>
  /** Marks the message as received (a reaction). */
  acknowledge: (message: ChannelMessage) => Promise<void>
  /** Inline-button clicks; absent ⇒ ignored. */
  processCallback?: (query: TgCallbackQuery) => Promise<void>
}

/** Routes one persisted update to the core. Allowlist and binding refusals are the core's. */
export function createUpdateHandler(deps: UpdateHandlerDeps): (update: TgUpdate) => Promise<void> {
  const ctx = { ...deps.bot, threads: deps.threads }
  return async update => {
    if (update.message) {
      const message = await toChannelMessage(update.message, update.update_id, ctx)
      if (message) await deliver(deps, message)
    } else if (update.edited_message && deps.processChange) {
      const change = await toChannelChange(update.edited_message, update.update_id, ctx)
      if (change) await deps.processChange(change)
    } else if (update.callback_query && deps.processCallback) {
      await deps.processCallback(update.callback_query)
    }
  }
}

/** A refusal confirmed unsent is retried once, after `retryAt`, replying only with the refusal. */
async function deliver(deps: UpdateHandlerDeps, message: ChannelMessage): Promise<void> {
  const ack = () => deps.acknowledge(message)
  try {
    return await deps.process(message, ack)
  } catch (error) {
    if (!(error instanceof UnsentRefusal)) return retryRepositoryNotices(error)
    if (error.retryAt === undefined) throw error.cause
    await new Promise(resolve => setTimeout(resolve, Math.max(error.retryAt! - Date.now(), 0)))
  }
  try {
    await deps.process({ ...message, retryRefusal: true }, ack)
  } catch (error) {
    throw error instanceof UnsentRefusal ? error.cause : error
  }
}
