import type { AnswerTools } from '../coordinator.js'
import { FakeAnthropicClient, isClassifyPrompt } from './fake-anthropic.js'

/**
 * A coordinator that answers with tools: it triages as `verdict`, runs the scripted calls through
 * the injected executor and answers with their results.
 */
export class FakeToolClient extends FakeAnthropicClient {
  readonly toolPrompts: string[] = []
  readonly offered: string[][] = []

  constructor(
    verdict: Record<string, unknown>,
    private readonly calls: readonly { name: string; input: unknown }[] = [],
  ) {
    super(prompt => (isClassifyPrompt(prompt) ? JSON.stringify(verdict) : 'plain answer'))
  }

  async toolReply(prompt: string, { tools, run }: AnswerTools) {
    this.toolPrompts.push(prompt)
    this.offered.push(tools.map(t => t.name))
    const results: string[] = []
    for (const { name, input } of this.calls) results.push((await run(name, input)).content)
    return { text: results.join('\n'), receipts: [] }
  }
}
