import {
  isAllowedAnswerer,
  type AnswerOutcome,
  type Click,
  type Question,
  type QuestionStore,
  type RaiseQuestion,
} from '@learnn/shared'
import type { Item, Table } from './client.js'
import { P, pad } from './keys.js'

const toQuestion = (i: Item): Question => ({
  id: i['id'] as number,
  teamId: i['teamId'] as string,
  channelId: i['channelId'] as string,
  threadTs: i['threadTs'] as string,
  jobId: i['jobId'] as string,
  action: i['action'] as string,
  prompt: i['prompt'] as string,
  options: i['options'] as string[],
  allowedAnswerers: i['allowedAnswerers'] as string[],
  expiresAt: i['expiresAt'] as number,
  status: i['status'] as 'open' | 'closed',
  ...(i['chosenOption'] === undefined ? {} : { chosenOption: i['chosenOption'] as string }),
  ...(i['messageTs'] === undefined ? {} : { messageTs: i['messageTs'] as string }),
})

const threadKey = (q: { teamId: string; channelId: string; threadTs: string; action: string }) =>
  `${q.teamId}#${q.channelId}#${q.threadTs}#${q.action}`

export class DynamoQuestions implements QuestionStore {
  constructor(
    private readonly t: Table,
    private readonly now: () => number = Date.now,
  ) {}

  private item(id: number, input: RaiseQuestion): Item {
    return {
      pk: P.questions,
      sk: pad(id),
      id,
      teamId: input.teamId,
      channelId: input.channelId,
      threadTs: input.threadTs,
      jobId: input.jobId,
      action: input.action,
      prompt: input.prompt,
      options: input.options,
      allowedAnswerers: input.requesterId ? [input.requesterId] : [],
      expiresAt: input.expiresAt,
      status: 'open',
    }
  }

  async raise(input: RaiseQuestion): Promise<Question> {
    const item = this.item(await this.t.nextSeq('questions'), input)
    await this.t.put(item)
    return toQuestion(item)
  }

  /** The marker is the single winner: it is free, or its question expired. */
  async raiseIfNoneOpen(input: RaiseQuestion): Promise<{ question: Question; created: boolean }> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const open = await this.findOpen(input.teamId, input.channelId, input.threadTs, input.action)
      if (open) return { question: open, created: false }
      const item = this.item(await this.t.nextSeq('questions'), input)
      const ok = await this.t.transact([
        { put: item },
        {
          put: {
            pk: P.questionOpen,
            sk: threadKey(input),
            qid: item['id'],
            expiresAt: input.expiresAt,
          },
          cond: 'attribute_not_exists(pk) OR expiresAt <= :now',
          values: { ':now': this.now() },
        },
      ])
      if (ok) return { question: toQuestion(item), created: true }
    }
    throw new Error('raiseIfNoneOpen kept conflicting')
  }

  find = async (id: number): Promise<Question | undefined> => {
    const i = await this.t.get(P.questions, pad(id))
    return i && toQuestion(i)
  }

  async findOpen(teamId: string, channelId: string, threadTs: string, action: string) {
    const now = this.now()
    return (await this.t.query(P.questions))
      .filter(
        i =>
          i['teamId'] === teamId &&
          i['channelId'] === channelId &&
          i['threadTs'] === threadTs &&
          i['action'] === action &&
          i['status'] === 'open' &&
          (i['expiresAt'] as number) > now,
      )
      .map(toQuestion)
      .sort((a, b) => b.id - a.id)[0]
  }

  async close(id: number): Promise<void> {
    const q = await this.t.update(P.questions, pad(id), {
      expr: 'SET #s = :c',
      cond: 'attribute_exists(pk)',
      names: { '#s': 'status' },
      values: { ':c': 'closed' },
    })
    if (q) await this.releaseMarker(q)
  }

  private async releaseMarker(q: Item): Promise<void> {
    const sk = threadKey(q as never)
    const marker = await this.t.get(P.questionOpen, sk)
    if (marker?.['qid'] === q['id'])
      await this.t.delete(P.questionOpen, sk, 'qid = :q').catch(() => false)
  }

  async setMessageTs(id: number, messageTs: string): Promise<void> {
    await this.t.update(P.questions, pad(id), {
      expr: 'SET messageTs = :m',
      cond: 'attribute_exists(pk)',
      values: { ':m': messageTs },
    })
  }

  async answer(id: number, click: Click, admins: readonly string[]): Promise<AnswerOutcome> {
    const q = await this.find(id)
    if (!q || !q.options.includes(click.option)) return { kind: 'unknown' }
    if (!isAllowedAnswerer(q, click.actorId, admins)) return { kind: 'refused' }
    if (await this.t.get(P.answers(id), click.actionKey)) return { kind: 'duplicate' }
    const won = await this.t.transact([
      {
        update: { pk: P.questions, sk: pad(id) },
        expr: 'SET #s = :c, chosenOption = :o, closedBy = :a',
        cond: '#s = :open AND expiresAt > :now',
        names: { '#s': 'status' },
        values: {
          ':c': 'closed',
          ':open': 'open',
          ':o': click.option,
          ':a': click.actorId,
          ':now': this.now(),
        },
      },
      this.record(id, click, true),
    ])
    const question = (await this.find(id)) as Question
    if (won) {
      await this.releaseMarker((await this.t.get(P.questions, pad(id))) as Item)
      return { kind: 'closed', question }
    }
    if (question.status === 'open') return { kind: 'expired' }
    const recorded = await this.t.put(this.record(id, click, false).put, 'attribute_not_exists(pk)')
    return recorded ? { kind: 'contribution', question } : { kind: 'duplicate' }
  }

  private record(id: number, click: Click, closing: boolean) {
    return {
      put: {
        pk: P.answers(id),
        sk: click.actionKey,
        actorId: click.actorId,
        option: click.option,
        closing,
      },
      cond: 'attribute_not_exists(pk)',
    }
  }
}
