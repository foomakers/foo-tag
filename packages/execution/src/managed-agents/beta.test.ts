import { describe, it, expect } from 'vitest'
import { MANAGED_AGENTS_BETA_HEADER, ANTHROPIC_BETA_HEADER_NAME } from './beta.js'

// Pinned-beta contract (ADR-004, DoD): the beta version is a single fixed value.
// This guard fails loudly if an SDK/endpoint update moves it, forcing a
// deliberate re-pin + contract re-check rather than a silent API change.
describe('Managed Agents beta pin', () => {
  it('pins the beta version to managed-agents-2026-04-01', () => {
    expect(MANAGED_AGENTS_BETA_HEADER).toBe('managed-agents-2026-04-01')
  })

  it('carries the pin on the anthropic-beta header', () => {
    expect(ANTHROPIC_BETA_HEADER_NAME).toBe('anthropic-beta')
  })
})
