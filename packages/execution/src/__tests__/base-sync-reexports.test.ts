import { describe, it, expect } from 'vitest'
import * as testUtils from '../test-utils/index.js'

// base-sync completion (review finding r2-1): the merge b46fd9f dropped origin/main's
// re-export of FakeManagedAgentsSdk from the @learnn/execution test-utils barrel. This RED
// witness discriminates the dropped re-export — it fails at the base and goes green only
// when test-utils/index.ts restores the FakeManagedAgentsSdk re-export.
describe('@learnn/execution test-utils re-exports (base-sync completion, r2-1)', () => {
  it('re-exports FakeManagedAgentsSdk from ./fake-managed-agents-sdk.js', () => {
    expect(typeof testUtils.FakeManagedAgentsSdk).toBe('function')
  })
})
