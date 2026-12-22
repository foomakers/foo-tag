import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { MIGRATIONS } from './migrations.js'

// Fingerprint of the schema as shipped before the storage move (ADR-009): data needs no migration.
describe('MIGRATIONS', () => {
  it('stay byte-identical to the schema shipped before the storage move', () => {
    const digest = createHash('sha256').update(MIGRATIONS.join('\n--\n')).digest('hex')
    expect(digest).toBe('da53138a82f99fce80eca9dc6417dbe7d0d3f7b6b447fbcab0f359ce1ea62d0a')
  })
})
