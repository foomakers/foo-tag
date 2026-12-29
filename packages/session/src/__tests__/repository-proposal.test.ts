import { describe, expect, it } from 'vitest'
import { BudgetRefusal } from '../coordinator.js'
import { PROPOSE_REPOSITORY, suggestRepository } from '../repository-proposal.js'
import { FakeAnthropicClient, FakeToolClient } from '../test-utils/index.js'

const allowed = ['org/web', 'org/api']
const request = { allowed, history: ['the login page of web is broken'], prompt: 'fix it' }
const proposing = (...repos: unknown[]) =>
  new FakeToolClient(
    {},
    repos.map(repo => ({ name: PROPOSE_REPOSITORY, input: { repo } })),
  )

describe('repository suggested by the coordinator', () => {
  it('offers one tool and gives the model the thread and the allowed repositories', async () => {
    const client = proposing('org/web')
    expect(await suggestRepository(client, request)).toBe('org/web')
    expect(client.offered).toEqual([[PROPOSE_REPOSITORY]])
    for (const part of [...allowed, 'the login page of web is broken', 'fix it'])
      expect(client.toolPrompts[0]).toContain(part)
  })

  it.each([
    ['outside the list', ['org/secret']],
    ['malformed', [{ name: 'org/web' }]],
    ['no call', []],
  ])('%s: no suggestion', async (_, calls) => {
    expect(await suggestRepository(proposing(...calls), request)).toBeUndefined()
  })

  it('keeps the allowed proposal when another one is not', async () => {
    expect(await suggestRepository(proposing('org/secret', 'ORG/API'), request)).toBe('org/api')
  })

  it('a model without tools, or a failed call, suggests nothing', async () => {
    expect(await suggestRepository(new FakeAnthropicClient(), request)).toBeUndefined()
    const failing = Object.assign(proposing(), { toolReply: () => Promise.reject(new Error('x')) })
    expect(await suggestRepository(failing, request)).toBeUndefined()
  })

  it('a spent budget is not hidden', async () => {
    const refusal = Object.create(BudgetRefusal.prototype) as BudgetRefusal
    const spent = Object.assign(proposing(), { toolReply: () => Promise.reject(refusal) })
    await expect(suggestRepository(spent, request)).rejects.toBe(refusal)
  })
})
