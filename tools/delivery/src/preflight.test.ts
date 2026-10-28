import { describe, expect, it } from 'vitest'
import { deployPreflight, releasePreflight } from './preflight.js'
import type { PrereqResult, RepoState } from './types.js'

const cleanMain: RepoState = { branch: 'main', clean: true, tagsAtHead: ['v0.1.0'] }
const prereqOk: PrereqResult = { ok: true, provider: 'managed-agents', missing: [] }

describe('releasePreflight', () => {
  it('passes on a clean main', () => {
    expect(releasePreflight(cleanMain).ok).toBe(true)
  })

  it('refuses off main', () => {
    const r = releasePreflight({ ...cleanMain, branch: 'feature/x' })
    expect(r.ok).toBe(false)
    expect(r.failures.join(' ')).toContain('must run on "main"')
  })

  it('refuses a dirty tree', () => {
    const r = releasePreflight({ ...cleanMain, clean: false })
    expect(r.ok).toBe(false)
    expect(r.failures.join(' ')).toContain('dirty')
  })
})

describe('deployPreflight', () => {
  it('passes on a clean, tagged checkout with prerequisites present', () => {
    expect(deployPreflight(cleanMain, prereqOk).ok).toBe(true)
  })

  it('refuses a dirty tree', () => {
    expect(deployPreflight({ ...cleanMain, clean: false }, prereqOk).ok).toBe(false)
  })

  it('refuses a non-tagged commit', () => {
    const r = deployPreflight({ ...cleanMain, tagsAtHead: [] }, prereqOk)
    expect(r.ok).toBe(false)
    expect(r.failures.join(' ')).toContain('not a tagged commit')
  })

  it('refuses when a host prerequisite is missing', () => {
    const missing: PrereqResult = { ok: false, provider: 'docker-pi', missing: ['Docker runtime'] }
    const r = deployPreflight(cleanMain, missing)
    expect(r.ok).toBe(false)
    expect(r.failures.join(' ')).toContain('Docker runtime')
  })
})
