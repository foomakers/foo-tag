import { describe, it, expect } from 'vitest'
import * as session from '../index.js'

// r5-7: base-sync merge 341d8fa dropped origin/main's skills API from the session barrel.
describe('@learnn/session public API union (r5-7)', () => {
  it('r5-7-w2 re-exports main skills API', () => {
    expect(typeof session.handleSkillCommand).toBe('function')
    expect(typeof session.SandboxSkillExecutor).toBe('function')
  })

  it('r5-7-c2 keeps the story stop/resume and sandbox-conversation exports', () => {
    expect(typeof session.stopJob).toBe('function')
    expect(typeof session.resumeJob).toBe('function')
    expect(typeof session.openSandboxConversation).toBe('function')
    expect(typeof session.handleMention).toBe('function')
  })
})
