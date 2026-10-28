// Resolve runtime configuration from an environment record (pure, so defaults are tested).
// The sandbox provider selects the deploy prerequisites (ADR-004); restart commands are
// overridable per host via env so the real process manager lives in the runbook, not here.

import { resolveProvider } from './prereq.js'
import type { Command, Provider } from './types.js'

export type Env = Record<string, string | undefined>

export function resolveProviderFromEnv(env: Env): Provider {
  return resolveProvider(env['SANDBOX_PROVIDER'])
}

function parseCommand(raw: string | undefined, fallback: Command): Command {
  const value = (raw ?? '').trim()
  if (value === '') return fallback
  const parts = value.split(/\s+/)
  return { cmd: parts[0]!, args: parts.slice(1) }
}

export function resolveBuildCommand(env: Env): Command {
  return parseCommand(env['LEARNN_BUILD_CMD'], { cmd: 'pnpm', args: ['run', 'build'] })
}

export function resolveStopCommand(env: Env): Command {
  return parseCommand(env['LEARNN_STOP_CMD'], {
    cmd: 'pnpm',
    args: ['--filter', '@learnn/service', 'run', 'stop'],
  })
}

export function resolveStartCommand(env: Env): Command {
  return parseCommand(env['LEARNN_START_CMD'], {
    cmd: 'pnpm',
    args: ['--filter', '@learnn/service', 'run', 'start'],
  })
}
