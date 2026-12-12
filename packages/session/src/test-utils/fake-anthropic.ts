import type { AnthropicClient } from '../coordinator.js'

export type FakeBehavior =
  | { reply: string }
  | { fail: true }
  | ((prompt: string) => string | Promise<string>)

/**
 * A fake coordinator. Scripts a single scripted reply, a failure (error path),
 * or a per-prompt function — the triage classifier and the answer both call
 * `complete`, so a function behavior lets a test answer each distinctly.
 */
export class FakeAnthropicClient implements AnthropicClient {
  readonly prompts: string[] = []

  constructor(private readonly behavior: FakeBehavior = { reply: 'Hello from the bot.' }) {}

  async complete(prompt: string, signal?: AbortSignal): Promise<string> {
    this.prompts.push(prompt)
    if (typeof this.behavior === 'function') {
      signal?.throwIfAborted()
      const reply = this.behavior(prompt)
      if (!signal || typeof reply === 'string') return reply
      // Like the SDK, reject a pending request when the caller cancels it.
      return new Promise<string>((resolve, reject) => {
        const cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        void reply.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
      })
    }
    if ('fail' in this.behavior) throw new Error('anthropic failure (fake)')
    return this.behavior.reply
  }
}

/** A classify-prompt is the triage call; everything else is the answer call. */
export function isClassifyPrompt(prompt: string): boolean {
  return prompt.includes('You are the triage step')
}

/**
 * Script a coordinator for the triage pipeline: the classifier call returns the
 * given verdict JSON, the answer call returns `answer`. `failAnswer` throws on
 * the answer call to exercise the generate-reply error path.
 */
export function scriptCoordinator(opts: {
  verdict: { verdict: string; confidence?: string; deferred?: string } | string
  answer?: string
  failAnswer?: boolean
}): FakeAnthropicClient {
  const verdictJson = typeof opts.verdict === 'string' ? opts.verdict : JSON.stringify(opts.verdict)
  return new FakeAnthropicClient((prompt: string): string => {
    if (isClassifyPrompt(prompt)) return verdictJson
    if (opts.failAnswer) throw new Error('anthropic failure (fake)')
    return opts.answer ?? 'the answer'
  })
}
