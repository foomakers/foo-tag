import { describe, it, expect } from 'vitest'
import * as collaboration from '../index.js'

// base-sync completion (review finding r2-1): the merge b46fd9f dropped origin/main's
// additions to the @learnn/collaboration public API. This RED witness discriminates the
// dropped index re-exports — it fails at the base and goes green only when index.ts
// restores the progress symbol and the session present* re-exports.
describe('@learnn/collaboration public API re-exports (base-sync completion, r2-1)', () => {
  it('re-exports CoalescedProgress from ./progress.js', () => {
    expect(typeof collaboration.CoalescedProgress).toBe('function')
  })

  it('re-exports the session present* functions from ./present.js', () => {
    expect(typeof collaboration.presentSessionOpenFailed).toBe('function')
    expect(typeof collaboration.presentSessionNotReady).toBe('function')
    expect(typeof collaboration.presentStreamInterrupted).toBe('function')
    expect(typeof collaboration.presentAttachmentsIgnored).toBe('function')
  })
})
