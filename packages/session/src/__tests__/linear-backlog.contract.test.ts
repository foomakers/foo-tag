import { describe, expect, it } from 'vitest'
import { LinearBacklogApi } from '@learnn/connectors'
import { createFakeLinearFetch, type FakeLinearIssue } from '@learnn/connectors/test-utils'
import { answerBacklog, parseBacklogQuery } from '../backlog.js'

const TOKEN = 'lin_api_SECRET'
const issue = (n: number, stateType: string, labels: string[]): FakeLinearIssue => ({
  identifier: `ENG-${n}`,
  number: n,
  title: `Issue ${n}`,
  url: 'u',
  stateType,
  labels,
})
const dataset = [issue(1, 'started', ['P0', 'bug']), issue(2, 'unstarted', ['P1'])]

const ask = async (
  question: string,
  behavior: Parameters<typeof createFakeLinearFetch>[0] = {},
) => {
  const logs: unknown[] = []
  const { fetch } = createFakeLinearFetch({ issues: dataset, ...behavior })
  const text = await answerBacklog(
    {
      backlog: new LinearBacklogApi({ token: TOKEN, fetch }),
      repo: { owner: 'learnn', name: 'learnn-tag' },
      botName: 'bot',
      logger: { error: (...a: unknown[]) => logs.push(a) } as never,
    },
    parseBacklogQuery(question, 'ENG'),
  )
  return { text, logs }
}

describe('Linear-tracked backlog answers (fake Linear API)', () => {
  it('AC-1: lists matching issues', async () => {
    const { text } = await ask('open P0 issues')
    expect(text).toBe('Found 1 open P0 issue:\n• ENG-1 — Issue 1 (open)')
  })

  it('AC-2: single issue by identifier, or plainly not found', async () => {
    expect((await ask('what is ENG-1?')).text).toBe('ENG-1 — Issue 1 (open) [P0, bug]')
    expect((await ask('what is ENG-9?')).text).toBe('No issue ENG-9 found in learnn/learnn-tag.')
  })

  it('AC-3: states that nothing matched', async () => {
    expect((await ask('closed issues')).text).toBe('No matching issues found in learnn/learnn-tag.')
  })

  it('AC-4: outage is reported, one diagnostic log, no secret anywhere', async () => {
    const { text, logs } = await ask('open issues', { fail: 401 })
    expect(text).toBe("bot couldn't reach the backlog right now. Please try again.")
    expect(logs).toHaveLength(1)
    expect(JSON.stringify([text, logs])).not.toContain(TOKEN)
  })

  it('AC-5: declines the write part, returns the read', async () => {
    const { text } = await ask('close ENG-1')
    expect(text).toContain('I can only read the backlog')
    expect(text).toContain('ENG-1 — Issue 1 (open)')
  })
})
