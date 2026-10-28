import { describe, expect, it } from 'vitest'
import {
  resolveBuildCommand,
  resolveProviderFromEnv,
  resolveStartCommand,
  resolveStopCommand,
} from './config.js'
import { commandKey } from './test-utils/fakes.js'

describe('config', () => {
  it('resolves the provider from the environment, defaulting to managed-agents', () => {
    expect(resolveProviderFromEnv({})).toBe('managed-agents')
    expect(resolveProviderFromEnv({ SANDBOX_PROVIDER: 'docker-pi' })).toBe('docker-pi')
  })

  it('uses documented default commands when the env does not override them', () => {
    expect(commandKey(resolveBuildCommand({}))).toBe('pnpm run build')
    expect(commandKey(resolveStopCommand({}))).toBe('pnpm --filter @learnn/service run stop')
    expect(commandKey(resolveStartCommand({}))).toBe('pnpm --filter @learnn/service run start')
  })

  it('honors an env override for the restart commands', () => {
    expect(commandKey(resolveStartCommand({ LEARNN_START_CMD: 'launchctl start learnn' }))).toBe(
      'launchctl start learnn',
    )
    expect(commandKey(resolveStopCommand({ LEARNN_STOP_CMD: 'launchctl stop learnn' }))).toBe(
      'launchctl stop learnn',
    )
  })
})
