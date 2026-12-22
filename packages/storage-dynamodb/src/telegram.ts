import type {
  TelegramQuestionStore,
  TelegramStore,
  TelegramThreadStore,
  TelegramUpdate,
  TelegramUpdateLog,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P, pad } from './keys.js'

const key = (chatId: string, messageId: string): string => `${chatId}#${messageId}`

class DynamoThreads implements TelegramThreadStore {
  constructor(private readonly t: Table) {}

  async record(chatId: string, messageId: string, thread: string): Promise<void> {
    await this.t.put(
      { pk: P.tgThreads, sk: key(chatId, messageId), thread },
      'attribute_not_exists(pk)',
    )
  }

  async lookup(chatId: string, messageId: string): Promise<string | undefined> {
    return (await this.t.get(P.tgThreads, key(chatId, messageId)))?.['thread'] as string | undefined
  }
}

class DynamoUpdates implements TelegramUpdateLog {
  constructor(private readonly t: Table) {}

  async persist(update: TelegramUpdate): Promise<{ isNew: boolean }> {
    const isNew = await this.t.put(
      {
        pk: P.tgUpdates,
        sk: pad(update.update_id),
        payload: JSON.stringify(update),
        handled: false,
      },
      'attribute_not_exists(pk)',
    )
    return { isNew }
  }

  async has(updateId: number): Promise<boolean> {
    return (await this.t.get(P.tgUpdates, pad(updateId))) !== undefined
  }

  async isProcessed(updateId: number): Promise<boolean> {
    return (await this.t.get(P.tgUpdates, pad(updateId)))?.['handled'] === true
  }

  async markProcessed(updateId: number): Promise<void> {
    await this.t.update(P.tgUpdates, pad(updateId), {
      expr: 'SET handled = :t',
      cond: 'attribute_exists(pk)',
      values: { ':t': true },
    })
  }

  async pending(): Promise<TelegramUpdate[]> {
    return (await this.t.query(P.tgUpdates))
      .filter(u => u['handled'] !== true)
      .map(u => JSON.parse(u['payload'] as string) as TelegramUpdate)
  }

  async offset(): Promise<number> {
    return ((await this.t.get(P.tgState, 'offset'))?.['off'] as number | undefined) ?? 0
  }

  async advanceOffset(offset: number): Promise<void> {
    await this.t.update(P.tgState, 'offset', {
      expr: 'SET off = :o',
      cond: 'attribute_not_exists(off) OR off < :o',
      values: { ':o': offset },
    })
  }
}

class DynamoQuestions implements TelegramQuestionStore {
  constructor(private readonly t: Table) {}

  async save(chatId: string, messageId: string, options: string[]): Promise<void> {
    await this.t.put({ pk: P.tgQuestions, sk: key(chatId, messageId), options })
  }

  async option(chatId: string, messageId: string, index: number): Promise<string | undefined> {
    const options = (await this.t.get(P.tgQuestions, key(chatId, messageId)))?.['options']
    return (options as string[] | undefined)?.[index]
  }
}

export const telegramStore = (t: Table): TelegramStore => ({
  threads: new DynamoThreads(t),
  updates: new DynamoUpdates(t),
  questions: new DynamoQuestions(t),
})
