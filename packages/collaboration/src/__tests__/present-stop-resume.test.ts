import { describe, it, expect } from 'vitest'
import {
  presentStopConfirmed,
  presentAlreadyStopped,
  presentResumeConfirmed,
  presentResumeStillBlocked,
  presentNothingToResume,
  presentJobClosed,
  presentUnauthorizedCommand,
} from '../present.js'

describe('stop/resume presentation (collaboration, T-4)', () => {
  it('maps each outcome to a distinct, non-empty thread message', () => {
    const messages = [
      presentStopConfirmed(),
      presentAlreadyStopped(),
      presentResumeConfirmed(),
      presentResumeStillBlocked(),
      presentNothingToResume(),
      presentJobClosed(),
      presentUnauthorizedCommand(),
    ]
    for (const message of messages) expect(message.trim().length).toBeGreaterThan(0)
    expect(new Set(messages).size).toBe(messages.length)
  })

  it('AC5: nothing-to-resume names that there is nothing to resume', () => {
    expect(presentNothingToResume().toLowerCase()).toContain('nothing to resume')
  })

  it('AC4: still-blocked makes clear the job will not proceed', () => {
    expect(presentResumeStillBlocked().toLowerCase()).toContain('still blocked')
  })
})
