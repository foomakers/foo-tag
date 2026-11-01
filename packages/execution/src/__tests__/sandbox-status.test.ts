import { describe, it, expect } from 'vitest'
import type { SandboxConfig } from '@learnn/shared'
import { sandboxProviderStatus, formatSandboxProviderStatus } from '../sandbox-status.js'

describe('sandbox provider status (AC-4)', () => {
  it('reports the global provider with no overrides', () => {
    const config: SandboxConfig = { provider: 'managed-agents', channelOverrides: {} }
    expect(sandboxProviderStatus(config)).toEqual({ global: 'managed-agents', overrides: [] })
    expect(formatSandboxProviderStatus(config)).toBe('sandbox provider: managed-agents')
  })

  it('reports per-channel overrides, sorted by channel id', () => {
    const config: SandboxConfig = {
      provider: 'managed-agents',
      channelOverrides: { Cz: 'docker-pi', Ca: 'managed-agents' },
    }
    expect(sandboxProviderStatus(config).overrides).toEqual([
      { channelId: 'Ca', provider: 'managed-agents' },
      { channelId: 'Cz', provider: 'docker-pi' },
    ])
    expect(formatSandboxProviderStatus(config)).toBe(
      [
        'sandbox provider: managed-agents',
        'channel overrides:',
        '  Ca → managed-agents',
        '  Cz → docker-pi',
      ].join('\n'),
    )
  })
})
