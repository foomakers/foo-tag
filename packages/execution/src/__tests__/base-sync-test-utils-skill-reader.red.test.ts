import { describe, it, expect } from 'vitest'
import * as testUtils from '../test-utils/index.js'

// r5-7: base-sync merge 341d8fa dropped origin/main's skill-reader fake from the test-utils barrel.
describe('execution test-utils barrel union (r5-7)', () => {
  it('r5-7-w1 exports InMemoryCloneSkillReader and it lists a layout', async () => {
    const reader = new testUtils.InMemoryCloneSkillReader({ '/r': { s: 'manifest' } })
    expect(await reader.listSkillDirs('/r')).toEqual(['s'])
    expect(await reader.readManifest('/r', 's')).toBe('manifest')
  })

  it('r5-7-c1 keeps the story InMemoryRunCapabilityStore and main fakes', () => {
    expect(typeof testUtils.InMemoryRunCapabilityStore).toBe('function')
    expect(typeof testUtils.InMemoryLocalCopy).toBe('function')
    expect(typeof testUtils.FakeManagedAgentsSdk).toBe('function')
  })
})
