import { createHash } from 'node:crypto'
import { type ConversationPublisher } from '@learnn/shared'

export interface ProposalSource {
  readonly channelId: string
  readonly threadTs: string
  readonly authorId: string
}

export type ProposeMemory = (input: unknown) => Promise<'posted' | 'duplicate' | 'withheld'>

export const memoryTool = {
  name: 'propose_memory',
  description:
    'Propose a lesson from this thread only when it is worth keeping in repository memory. A human applies the suggestion through a pull request.',
  input_schema: {
    type: 'object' as const,
    properties: {
      target: {
        type: 'string',
        description: 'AGENTS.md or a file under .pair/adoption/, if known.',
      },
      change: { type: 'string', description: 'The exact change to propose.' },
    },
    required: ['change'],
    additionalProperties: false,
  },
}

/** Durable post-once record, so a restart does not repost an identical proposal. */
export interface ProposalLedger {
  has(key: string): Promise<boolean>
  record(key: string): Promise<void>
}

type Render = (
  input: unknown,
  source: ProposalSource,
) => { text: string; suggestion: string } | null

export class MemoryProposals {
  private readonly posts = new Map<string, Promise<void>>()

  constructor(
    private readonly publisher: ConversationPublisher,
    private readonly render: Render,
    private readonly ledger?: ProposalLedger,
  ) {}

  async propose(
    source: ProposalSource,
    input: unknown,
  ): Promise<'posted' | 'duplicate' | 'withheld'> {
    const proposal = this.render(input, source)
    if (!proposal) return 'withheld'
    const { channelId, threadTs } = source
    const key = createHash('sha256')
      .update(JSON.stringify([channelId, threadTs, proposal.suggestion]))
      .digest('hex')
    const stored = `memory:${key}`
    if (await this.ledger?.has(stored)) return 'duplicate'
    const existing = this.posts.get(key)
    if (existing) {
      await existing
      return 'duplicate'
    }
    const post = this.publisher.publishInThread({
      channelId,
      threadTs,
      text: proposal.text,
      broadcast: true,
    })
    this.posts.set(key, post)
    try {
      await post
      await this.ledger?.record(stored)
      return 'posted'
    } catch (error) {
      this.posts.delete(key)
      throw error
    }
  }
}
