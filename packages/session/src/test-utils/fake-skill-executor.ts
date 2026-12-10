import type { SkillExecutor, SkillRunInvocation, SkillRunResult } from '../skills/dispatch.js'

/**
 * A recording fake `SkillExecutor`. It never touches a model or a real sandbox —
 * it records each invocation and returns a scripted result, so a test can assert
 * a `run` command dispatched with the right input and grants and no triage ran.
 */
export class FakeSkillExecutor implements SkillExecutor {
  readonly invocations: SkillRunInvocation[] = []

  constructor(
    private readonly reply: (invocation: SkillRunInvocation) => SkillRunResult = inv => ({
      status: 'completed',
      output: `ran ${inv.skill}${inv.input === '' ? '' : ` with: ${inv.input}`}`,
    }),
  ) {}

  async run(invocation: SkillRunInvocation): Promise<SkillRunResult> {
    this.invocations.push(invocation)
    return this.reply(invocation)
  }
}

/** A recording `SlackPublisher` for thread-reply assertions. */
export class RecordingPublisher {
  readonly replies: Array<{ channelId: string; threadTs: string; text: string }> = []

  async publishInThread(reply: {
    channelId: string
    threadTs: string
    text: string
  }): Promise<void> {
    this.replies.push(reply)
  }

  async addReaction(): Promise<void> {}
}
