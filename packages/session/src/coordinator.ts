import Anthropic from '@anthropic-ai/sdk'

/** The coordinator's view of the model provider — a seam the tests fake. */
export interface AnthropicClient {
  complete(prompt: string, signal?: AbortSignal): Promise<string>
}

export type ReplyResult = { ok: true; text: string } | { ok: false }

/**
 * Generate a reply, converting any provider failure/timeout into a typed
 * negative result so the pipeline can post an error in the thread (edge case).
 */
export async function generateReply(client: AnthropicClient, prompt: string): Promise<ReplyResult> {
  try {
    const text = await client.complete(prompt)
    return { ok: true, text }
  } catch {
    return { ok: false }
  }
}

function extractText(blocks: Anthropic.ContentBlock[]): string {
  return blocks
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map(b => b.text)
    .join('')
}

/** Real coordinator over `@anthropic-ai/sdk`; the key stays in the service. */
export class RealAnthropicClient implements AnthropicClient {
  private readonly client: Anthropic

  constructor(
    apiKey: string,
    private readonly model: string,
  ) {
    this.client = new Anthropic({ apiKey })
  }

  async complete(prompt: string, signal?: AbortSignal): Promise<string> {
    const response = await this.client.messages.create(
      {
        model: this.model,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      },
      { signal },
    )
    return extractText(response.content)
  }
}
