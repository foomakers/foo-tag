import { describe, it, expect } from 'vitest'
import { connectorFor } from '../tracker-connector.js'

describe('connectorFor', () => {
  it('github is available', () => expect(connectorFor('github').kind).toBe('available'))
  it('linear is a typed unavailable', () =>
    expect(connectorFor('linear')).toMatchObject({ kind: 'unavailable', tracker: 'linear' }))
})
