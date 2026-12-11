import { memoryTool, type ProposeMemory } from '@learnn/execution'
import Anthropic from '@anthropic-ai/sdk'

/** The coordinator's view of the model provider — a seam the tests fake. */
export interface AnthropicClient {
  complete(prompt: string): Promise<string>
  memoryReply?(prompt: string): Promise<{ text: string; proposals: unknown[] }>
}

export type ReplyResult = { ok: true; text: string } | { ok: false }

/**
 * Generate a reply, converting any provider failure/timeout into a typed
 * negative result so the pipeline can post an error in the thread (edge case).
 */
export async function generateReply(
  client: AnthropicClient,
  prompt: string,
  propose?: ProposeMemory,
): Promise<ReplyResult> {
  let answer: { text: string; proposals: unknown[] }
  try {
    if (!client.memoryReply || !propose) return { ok: true, text: await client.complete(prompt) }
    answer = await client.memoryReply(prompt)
  } catch {
    return { ok: false }
  }
  const receipts = []
  for (const input of answer.proposals) receipts.push(`Memory proposal: ${await propose(input)}.`)
  return { ok: true, text: [answer.text, ...receipts].filter(Boolean).join('\n') }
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
    fetch?: typeof globalThis.fetch,
  ) {
    this.client = new Anthropic({ apiKey, ...(fetch ? { fetch } : {}) })
  }

  async complete(prompt: string): Promise<string> {
    return extractText(await this.request(prompt, false))
  }

  async memoryReply(prompt: string) {
    const content = await this.request(prompt, true)
    const proposals = content.flatMap(block =>
      block.type === 'tool_use' && block.name === memoryTool.name ? [block.input] : [],
    )
    return { text: extractText(content), proposals }
  }

  private async request(prompt: string, withMemory: boolean) {
    const response = await this.client.messages.create({
      ...(withMemory ? { tools: [memoryTool] } : {}),
      model: this.model,
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    })
    return response.content
  }
}
