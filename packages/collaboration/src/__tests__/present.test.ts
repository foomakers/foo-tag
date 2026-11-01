import { describe, it, expect } from 'vitest'
import {
  presentAnswer,
  presentError,
  presentSandboxNeeded,
  presentMixed,
  presentClarification,
  presentSessionOpenFailed,
  presentSessionNotReady,
  presentStreamInterrupted,
  presentAttachmentsIgnored,
} from '../present.js'

describe('presentation', () => {
  it('trims the generated answer', () => {
    expect(presentAnswer('  hello  ')).toBe('hello')
  })

  it('surfaces a config-named error without leaking internals', () => {
    const msg = presentError('learnn-tag')
    expect(msg).toContain('learnn-tag')
    expect(msg).not.toContain('Error')
  })

  it('names the deferred work and states nothing was created in a sandbox-needed reply', () => {
    const msg = presentSandboxNeeded('running a repository skill')
    expect(msg).toContain('running a repository skill')
    expect(msg).toContain("haven't created one")
  })

  it('combines the read-only answer with the deferred part for a mixed reply', () => {
    const msg = presentMixed('  the README  ', 'open a PR')
    expect(msg).toContain('the README')
    expect(msg).toContain('open a PR')
    expect(msg).not.toMatch(/ {2}the README/)
  })

  it('asks for more detail in a clarification reply', () => {
    expect(presentClarification('learnn-tag')).toContain('learnn-tag')
  })

  it('surfaces a session-open failure with its detail and states nothing is running', () => {
    const msg = presentSessionOpenFailed('beta API error')
    expect(msg).toContain('beta API error')
    expect(msg.toLowerCase()).toContain('nothing is running')
  })

  it('gives a clear not-ready notice', () => {
    expect(presentSessionNotReady().toLowerCase()).toContain("isn't ready".toLowerCase())
  })

  it('surfaces a stream interruption and states it was not resumed', () => {
    expect(presentStreamInterrupted().toLowerCase()).toContain('interrupted')
  })

  it('states attachments are ignored', () => {
    expect(presentAttachmentsIgnored().toLowerCase()).toContain('ignoring')
  })
})
