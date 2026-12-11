import { createHash } from 'node:crypto'
import type { SlackPublisher } from '@learnn/slack'

export interface ProposalSource {
  readonly channelId: string
  readonly threadTs: string
  readonly authorId: string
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
