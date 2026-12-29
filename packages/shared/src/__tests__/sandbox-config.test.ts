import { describe, it, expect } from 'vitest'
import {
  loadPatchConfig,
  loadSandboxConfig,
  sandboxConfigSchema,
  SANDBOX_PROVIDERS,
} from '../sandbox-config.js'

describe('patch retention and size', () => {
  it('defaults to 30 days and 5 MB', () => {
    expect(loadPatchConfig({})).toEqual({ retentionDays: 30, maxBytes: 5_000_000 })
  })

  it('reads positive whole days and bytes from the deployment', () => {
    expect(loadPatchConfig({ PATCH_RETENTION_DAYS: '7', PATCH_MAX_BYTES: '512' })).toEqual({
      retentionDays: 7,
      maxBytes: 512,
    })
  })

  it.each(['PATCH_RETENTION_DAYS', 'PATCH_MAX_BYTES'])('rejects invalid %s', key => {
    for (const value of ['0', '-1', '1.5', 'NaN']) {
      expect(() => loadPatchConfig({ [key]: value })).toThrow(key)
    }
  })
})

describe('sandbox config schema', () => {
  it('accepts a valid global provider (AC-1)', () => {
    const cfg = loadSandboxConfig({ SANDBOX_PROVIDER: 'managed-agents' })
    expect(cfg.provider).toBe('managed-agents')
    expect(cfg.channelOverrides).toEqual({})
  })

  it('accepts docker-pi as a valid value even though its impl is out of scope', () => {
    expect(loadSandboxConfig({ SANDBOX_PROVIDER: 'docker-pi' }).provider).toBe('docker-pi')
  })

  it('exposes exactly the two supported provider values', () => {
    expect([...SANDBOX_PROVIDERS]).toEqual(['managed-agents', 'docker-pi'])
  })

  it('fails closed on an unknown global provider value (AC-3)', () => {
    expect(() => loadSandboxConfig({ SANDBOX_PROVIDER: 'nope' })).toThrowError(/provider/)
  })

  it('fails closed on a missing global provider value (AC-3)', () => {
    expect(() => loadSandboxConfig({})).toThrowError(/provider/)
  })

  it('reads per-channel overrides from the env JSON map (AC-2)', () => {
    const cfg = loadSandboxConfig({
      SANDBOX_PROVIDER: 'managed-agents',
      SANDBOX_CHANNEL_PROVIDERS: '{"C123":"docker-pi"}',
    })
    expect(cfg.channelOverrides).toEqual({ C123: 'docker-pi' })
  })

  it('fails closed when a per-channel override is an invalid value (boundary, AC-3)', () => {
    expect(() =>
      loadSandboxConfig({
        SANDBOX_PROVIDER: 'managed-agents',
        SANDBOX_CHANNEL_PROVIDERS: '{"C123":"nope"}',
      }),
    ).toThrowError(/channelOverrides|provider/)
  })

  it('fails closed on malformed per-channel override JSON', () => {
    expect(() =>
      loadSandboxConfig({
        SANDBOX_PROVIDER: 'managed-agents',
        SANDBOX_CHANNEL_PROVIDERS: 'not-json',
      }),
    ).toThrowError(/channelOverrides/)
  })

  it('treats an empty override env value as no overrides (missing key falls back to global)', () => {
    const cfg = loadSandboxConfig({
      SANDBOX_PROVIDER: 'managed-agents',
      SANDBOX_CHANNEL_PROVIDERS: '',
    })
    expect(cfg.channelOverrides).toEqual({})
  })

  it('rejects an empty channel-override map key', () => {
    const parsed = sandboxConfigSchema.safeParse({
      provider: 'managed-agents',
      channelOverrides: { '': 'docker-pi' },
    })
    expect(parsed.success).toBe(false)
  })
})
