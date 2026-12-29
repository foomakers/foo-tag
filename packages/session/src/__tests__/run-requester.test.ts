import { expect, it } from 'vitest'
import type { StartJobRequest } from '@learnn/execution'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import { createLogger } from '@learnn/shared'
import { runConversation } from '../sandbox-start.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'

const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }

/** Records the request and refuses it: only what the run starts with matters here. */
function refusing() {
  const requests: StartJobRequest[] = []
  const provider = new InMemoryFakeSandboxProvider()
  provider.startJob = async request => {
    requests.push(request)
    throw new Error('fixture startup refused')
  }
  return { provider, requests }
}

const logger = createLogger('silent')
const progress = { open: async () => 'p1', update: async () => {} }

const converse = (provider: InMemoryFakeSandboxProvider, userId?: string) =>
  runConversation(
    { sandbox: { provider, progress, logger }, logger },
    { thread, repo: 'o/r', prompt: 'go', ...(userId && { userId }) },
  )

const skill = (provider: InMemoryFakeSandboxProvider, userId?: string) =>
  new SandboxSkillExecutor(provider).run(
    {
      ...{ channelId: 'C1', repo: 'o/r', skill: 'refine', input: '' },
      grants: { connectors: ['linear'], levels: ['write'] },
      ...(userId && { userId }),
    },
    thread,
  )

it.each([
  ['conversation', converse],
  ['skill', skill],
])('a %s starts for its thread and the member who asked', async (_, start) => {
  const { provider, requests } = refusing()
  await start(provider, 'U1')
  expect(requests[0]?.requester).toEqual({ ...thread, userId: 'U1' })
})

it.each([
  ['conversation', converse],
  ['skill', skill],
])('a %s without a known member starts for nobody', async (_, start) => {
  const { provider, requests } = refusing()
  await start(provider)
  expect(requests).toHaveLength(1)
  expect(requests[0]).not.toHaveProperty('requester')
})
