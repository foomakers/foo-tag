import type { AnthropicClient } from '../coordinator.js'

/** A fake coordinator: returns a scripted reply, or fails to exercise the error path. */
export class FakeAnthropicClient implements AnthropicClient {
  readonly prompts: string[] = []

  constructor(
    private readonly behavior: { reply: string } | { fail: true } = {
      reply: 'Hello from the bot.',
    },
  ) {}

  async complete(prompt: string): Promise<string> {
    this.prompts.push(prompt)
    if ('fail' in this.behavior) throw new Error('anthropic failure (fake)')
    return this.behavior.reply
  }
}
