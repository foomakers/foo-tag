// Reusable in-memory test doubles (no mocks — per the testing strategy): a scripted
// CommandRunner that records its calls, a recording logger, and configurable prerequisite
// probes. Implement the real interfaces and are injected by construction; self-tested.

import type { Command, CommandResult, CommandRunner, Logger, PrereqProbes } from '../types.js'

export interface RecordedCall {
  cmd: string
  args: readonly string[]
  key: string
}

export interface FakeRunner {
  run: CommandRunner
  calls: RecordedCall[]
}

const OK: CommandResult = { code: 0, stdout: '', stderr: '' }

/**
 * Build a CommandRunner from a response map keyed by `"<cmd> <args...>"`. Lookup is exact,
 * then longest matching prefix, else `fallback`. Every call is recorded in order.
 */
export function fakeRunner(
  responses: Record<string, Partial<CommandResult>>,
  fallback: Partial<CommandResult> = {},
): FakeRunner {
  const calls: RecordedCall[] = []
  const run: CommandRunner = (cmd, args) => {
    const key = [cmd, ...args].join(' ')
    calls.push({ cmd, args, key })
    if (key in responses) return { ...OK, ...responses[key] }
    const prefix = Object.keys(responses)
      .filter(k => key.startsWith(k))
      .sort((a, b) => b.length - a.length)[0]
    if (prefix) return { ...OK, ...responses[prefix] }
    return { ...OK, ...fallback }
  }
  return { run, calls }
}

export interface RecordingLogger extends Logger {
  infos: string[]
  errors: string[]
}

export function recordingLogger(): RecordingLogger {
  const infos: string[] = []
  const errors: string[] = []
  return {
    infos,
    errors,
    info: m => infos.push(m),
    error: m => errors.push(m),
  }
}

export function fakeProbes(overrides: Partial<PrereqProbes> = {}): PrereqProbes {
  return {
    envFilePresent: overrides.envFilePresent ?? (() => true),
    dockerRunning: overrides.dockerRunning ?? (() => true),
    credentialProxyTunnelReachable: overrides.credentialProxyTunnelReachable ?? (() => true),
  }
}

/** Index of recorded commands matching `<cmd> <args...>` by prefix, for ordering assertions. */
export function indexOfCall(calls: readonly RecordedCall[], prefix: string): number {
  return calls.findIndex(c => c.key.startsWith(prefix))
}

export function commandKey(c: Command): string {
  return [c.cmd, ...c.args].join(' ')
}
