import { describe, it, expect } from 'vitest'
import { connectorFor } from '../tracker-connector.js'

describe('connectorFor', () => {
  it('github is available', () => expect(connectorFor('github').kind).toBe('available'))
  it('linear is available', () =>
    expect(connectorFor('linear')).toEqual({ kind: 'available', tracker: 'linear' }))
})
