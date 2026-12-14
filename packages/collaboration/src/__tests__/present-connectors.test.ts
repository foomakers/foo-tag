import { describe, it, expect } from 'vitest'
import { presentConnectorNotice, presentStatus } from '../present.js'

describe('presentConnectorNotice', () => {
  it('outage: says unavailable and that work is kept', () => {
    const t = presentConnectorNotice({
      connector: 'github',
      event: 'unavailable',
      reason: 'transient-timeout',
    })
    expect(t).toContain('`github` is unavailable')
    expect(t).toContain('kept')
  })
  it('revoked: names the reason and that skills are blocked', () => {
    const t = presentConnectorNotice({
      connector: 'github',
      event: 'unavailable',
      reason: 'revoked',
    })
    expect(t).toContain('key revoked')
    expect(t).toContain('blocked')
  })
  it('recovery', () => {
    expect(presentConnectorNotice({ connector: 'github', event: 'recovered' })).toContain('is back')
  })
  it('escapes the connector name', () => {
    expect(presentConnectorNotice({ connector: '<@U1>', event: 'recovered' })).toContain(
      '&lt;@U1&gt;',
    )
  })
})

describe('presentStatus connectors', () => {
  const base = { repo: 'a/b', channelId: 'C1', pending: 0 }
  it('unchanged without connectors', () => {
    expect(presentStatus(base)).not.toContain('Connector')
  })
  it('lists state, queue depth and blocks', () => {
    const t = presentStatus({
      ...base,
      connectors: [
        { name: 'github', status: 'unavailable', reason: 'revoked', queued: 2 },
        { name: 'linear', status: 'available', queued: 0 },
      ],
    })
    expect(t).toContain(
      '`github`: unavailable (key revoked — a new key is needed), queued: 2, skills blocked',
    )
    expect(t).toContain('`linear`: available, queued: 0')
  })
})
