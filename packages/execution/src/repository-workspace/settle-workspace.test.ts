import { describe, it, expect } from 'vitest'
import { settleWorkspace } from './settle-workspace.js'

describe('settleWorkspace', () => {
  it('failed save keeps the workspace and reports checkpoint_failed', async () => {
    let disposed = false
    const result = await settleWorkspace({ verified: false }, async () => {
      disposed = true
    })
    expect(result).toBe('checkpoint_failed')
    expect(disposed).toBe(false)
  })

  it('verified save cleans the workspace', async () => {
    let disposed = false
    const result = await settleWorkspace({ verified: true }, async () => {
      disposed = true
    })
    expect(result).toBe('cleaned')
    expect(disposed).toBe(true)
  })
})
