import { describe, it, expect } from 'vitest'
import * as execution from '../index.js'

// base-sync completion (GREEN contract gap r3-g1-gap1): the merge b46fd9f also dropped
// origin/main's managed-agents export blocks from the @learnn/execution public API barrel
// (packages/execution/src/index.ts) — a fourth conflicting source file beyond classes A/B/C.
// This RED class-D custody witness discriminates the dropped barrel re-export — it fails at
// the base and goes green only when index.ts restores origin/main's managed-agents exports
// (taking main's side) while preserving the branch's own skill-loader/skill-validator exports.
describe('@learnn/execution public API re-exports (base-sync completion, r3-g1-gap1)', () => {
  it('re-exports ManagedAgentsSandboxProvider from ./managed-agents/provider.js', () => {
    expect(typeof execution.ManagedAgentsSandboxProvider).toBe('function')
  })
})
