import { expect, it } from 'vitest'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import type { StartJobRequest } from '@learnn/execution'
import { SandboxSkillExecutor, type SkillRunInvocation } from '../skills/dispatch.js'
import {
  linearRefinementProposal,
  linearRefinementTarget,
  refinementProposal,
  refinementTarget,
} from '../skills/refinement.js'

const invocation: SkillRunInvocation = {
  ...{ channelId: 'C1', repo: 'o/r', skill: 'refine', input: '#12' },
  grants: { connectors: ['github', 'linear'], levels: ['write'] },
}
const fromPlugin = { ...invocation, plugin: 'flow' }

it('names the plugin to the agent and the skill its sandbox must have', async () => {
  const requests: StartJobRequest[] = []
  class Recording extends InMemoryFakeSandboxProvider {
    override async startJob(request: StartJobRequest) {
      requests.push(request)
      throw new Error('enough')
    }
  }
  const executor = new SandboxSkillExecutor(new Recording())
  await executor.run(fromPlugin)
  await executor.run({ ...invocation, input: '' })
  expect(requests[0]).toMatchObject({
    prompt: 'Run the skill "refine" of the plugin "flow".',
    pluginSkill: 'refine',
  })
  expect(requests[1]?.prompt).toBe('Run the repository skill "refine".')
  expect(requests[1]).not.toHaveProperty('pluginSkill')
})

it('gives a plugin skill no tracker write, whatever its name and grants declare', () => {
  const output = JSON.stringify({ refinedBody: 'b', summary: 's' })
  expect(refinementTarget(invocation)).toBe(12)
  expect(refinementTarget(fromPlugin)).toBeUndefined()
  expect(refinementProposal(fromPlugin, output)).toBeUndefined()
  expect(linearRefinementTarget({ ...invocation, input: 'new' })).toEqual({ kind: 'create' })
  expect(linearRefinementTarget({ ...fromPlugin, input: 'new' })).toBeUndefined()
  expect(linearRefinementProposal({ ...fromPlugin, input: 'new' }, output)).toBeUndefined()
})
