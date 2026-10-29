import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { isBoundChannel, boundRepo } from '../binding.js'

describe('channel binding', () => {
  const config = makeTestConfig()

  it('actions only the bound channel', () => {
    expect(isBoundChannel(config, 'C_LEARNN_TAG')).toBe(true)
    expect(isBoundChannel(config, 'C_OTHER')).toBe(false)
  })

  it('exposes the bound repository', () => {
    expect(boundRepo(config)).toBe('learnn-com/learnn-tag')
  })

  it('fails closed for an unresolvable channel id (AC-1 invalid input)', () => {
    expect(isBoundChannel(config, '')).toBe(false)
  })

  it('fails closed for any channel that is not the bound one (AC-1)', () => {
    expect(isBoundChannel(config, 'C_UNKNOWN')).toBe(false)
    expect(isBoundChannel(config, 'c_learnn_tag')).toBe(false)
  })
})
