import { describe, it, expect } from 'vitest'
import { answerCodeQuestion, type CodeAnswerReply } from './code-answer.js'
import { InMemoryGitWorkspace } from './test-utils/in-memory-git-workspace.js'

const HEAD = 'c0ffee0000000000000000000000000000000000'
const INABILITY = "I can't ground this answer right now."

function recorder(): {
  replies: CodeAnswerReply[]
  coordinatorCalls: number
  replyInThread: (reply: CodeAnswerReply) => Promise<void>
  coordinator: () => Promise<string>
} {
  const replies: CodeAnswerReply[] = []
  const state = { coordinatorCalls: 0 }
  return {
    replies,
    get coordinatorCalls() {
      return state.coordinatorCalls
    },
    replyInThread: async (reply: CodeAnswerReply) => {
      replies.push(reply)
    },
    coordinator: async () => {
      state.coordinatorCalls += 1
      return 'GROUNDED ANSWER'
    },
  }
}

describe('answerCodeQuestion (coordinator reply-in-thread wiring)', () => {
  it('r0-1 W1 (AC-1): grounded question replies in thread citing the files read', async () => {
    const workspace = new InMemoryGitWorkspace({
      remoteHead: HEAD,
      localCommit: HEAD,
      files: { 'README.md': '# learnn-tag', 'src/app.ts': 'export const x = 1' },
    })
    const fake = recorder()

    await answerCodeQuestion({
      workspace,
      question: { paths: ['README.md', 'src/app.ts'] },
      coordinator: fake.coordinator,
      replyInThread: fake.replyInThread,
      inabilityMessage: INABILITY,
    })

    expect(fake.coordinatorCalls).toBe(1)
    expect(fake.replies).toHaveLength(1)
    expect(fake.replies[0]).toEqual({
      text: 'GROUNDED ANSWER',
      citedFiles: ['README.md', 'src/app.ts'],
    })
  })

  it('r0-1 I1 (AC-1 x AC-5): citations list the files read, never a requested missing path', async () => {
    const workspace = new InMemoryGitWorkspace({
      remoteHead: HEAD,
      localCommit: HEAD,
      files: { 'README.md': '# learnn-tag' },
    })
    const fake = recorder()

    await answerCodeQuestion({
      workspace,
      question: { paths: ['README.md', 'does/not/exist.ts'] },
      coordinator: fake.coordinator,
      replyInThread: fake.replyInThread,
      inabilityMessage: INABILITY,
    })

    expect(fake.replies).toHaveLength(1)
    expect(fake.replies[0].citedFiles).toEqual(['README.md'])
  })

  it('r0-1 W2 (AC-4): refresh failure replies inability, cites nothing, calls no coordinator', async () => {
    const workspace = new InMemoryGitWorkspace({
      remoteHead: HEAD,
      localCommit: null,
      files: { 'README.md': '# learnn-tag' },
      failRefresh: true,
    })
    const fake = recorder()

    await answerCodeQuestion({
      workspace,
      question: { paths: ['README.md'] },
      coordinator: fake.coordinator,
      replyInThread: fake.replyInThread,
      inabilityMessage: INABILITY,
    })

    expect(fake.coordinatorCalls).toBe(0)
    expect(fake.replies).toEqual([{ text: INABILITY, citedFiles: [] }])
    expect(workspace.readPaths).toEqual([])
  })
})
