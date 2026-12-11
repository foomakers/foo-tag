import { createHash } from 'node:crypto'
import type { SlackPublisher } from '@learnn/slack'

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

type Render = (
  input: unknown,
  source: ProposalSource,
) => { text: string; suggestion: string } | null

export class MemoryProposals {
  private readonly posts = new Map<string, Promise<void>>()

  constructor(
    private readonly publisher: SlackPublisher,
    private readonly render: Render,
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
      return 'posted'
    } catch (error) {
      this.posts.delete(key)
      throw error
    }
  }
}
