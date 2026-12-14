import { memoryTool, type ProposeMemory } from '@learnn/execution'
import Anthropic from '@anthropic-ai/sdk'
import { anthropicInputBound } from '@learnn/execution'
import type { Budget, BudgetBlock } from './budget/index.js'

const MAX_OUTPUT_TOKENS = 1024

export class BudgetRefusal extends Error {
  constructor(readonly block: BudgetBlock) {
    super(block.reason)
  }
}

/** The coordinator's view of the model provider — a seam the tests fake. */
export interface AnthropicClient {
  complete(prompt: string, signal?: AbortSignal): Promise<string>
  memoryReply?(
    prompt: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; proposals: unknown[] }>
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
  } catch (error) {
    if (error instanceof BudgetRefusal) throw error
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

// Each mention gets a new client, but all mentions in a thread spend from the same job.
const pendingByJob = new Map<string, Promise<unknown>>()

function serializeJob<T>(jobId: string, generate: () => Promise<T>): Promise<T> {
  const previous = pendingByJob.get(jobId) ?? Promise.resolve()
  const current = previous.then(generate, generate)
  pendingByJob.set(jobId, current)
  return current.finally(() => {
    if (pendingByJob.get(jobId) === current) pendingByJob.delete(jobId)
  })
}

/** Real coordinator over `@anthropic-ai/sdk`; the key stays in the service. */
export class RealAnthropicClient implements AnthropicClient {
  private readonly client: Anthropic

  constructor(
    apiKey: string,
    private readonly model: string,
    private readonly budget: Budget,
    private readonly run: { runId: string; jobId: string },
  ) {
    this.client = new Anthropic({ apiKey, maxRetries: 0 })
  }

  async complete(prompt: string, signal?: AbortSignal): Promise<string> {
    return extractText(await this.request(prompt, false, signal))
  }

  async memoryReply(prompt: string, signal?: AbortSignal) {
    const content = await this.request(prompt, true, signal)
    const proposals = content.flatMap(block =>
      block.type === 'tool_use' && block.name === memoryTool.name ? [block.input] : [],
    )
    return { text: extractText(content), proposals }
  }

  private async request(prompt: string, withMemory: boolean, signal?: AbortSignal) {
    const request = {
      ...(withMemory ? { tools: [memoryTool] } : {}),
      model: this.model,
      messages: [{ role: 'user' as const, content: prompt }],
    }
    const options = signal && { signal }
    const { input_tokens } = await this.client.messages.countTokens(request, options)
    signal?.throwIfAborted()
    return serializeJob(this.run.jobId, async () => {
      signal?.throwIfAborted()
      const promptTokens = this.budget.requiresInputBound(this.model)
        ? await anthropicInputBound(this.client, this.model, input_tokens, signal)
        : input_tokens
      signal?.throwIfAborted()
      const scope = { ...this.run, model: this.model }
      const decision = this.budget.check({
        ...scope,
        promptTokens,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
      })
      if (!decision.allowed) throw new BudgetRefusal(decision.block)

      const { content, usage } = await this.client.messages.create(
        { ...request, max_tokens: MAX_OUTPUT_TOKENS },
        options,
      )
      this.budget.record({
        ...scope,
        inputTokens:
          usage.input_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      })
      return content
    })
  }
}
