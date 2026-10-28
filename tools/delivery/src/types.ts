// Shared types for the delivery tooling. Effects are injected by construction (no mocks):
// a CommandRunner for git/gh/turbo, probes for host prerequisites, a logger for messages.
// See decision-log/2026-10-27-testing-strategy.md and ADR-002 (manual deploy from main, POC).

export const PROVIDERS = ['managed-agents', 'docker-pi'] as const
export type Provider = (typeof PROVIDERS)[number]

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/** A command to run, captured so tests can assert ordering (e.g. stop before start). */
export interface Command {
  cmd: string
  args: readonly string[]
}

/** Runs a command and returns its result. Never throws on a non-zero exit. */
export type CommandRunner = (cmd: string, args: readonly string[]) => CommandResult

export interface Logger {
  info(message: string): void
  error(message: string): void
}

/** The repository state deploy/release guards reason about. */
export interface RepoState {
  branch: string
  clean: boolean
  tagsAtHead: readonly string[]
}

export interface PreflightResult {
  ok: boolean
  failures: readonly string[]
}

/** Host-prerequisite probes, injected so the guards stay pure and testable. */
export interface PrereqProbes {
  envFilePresent(): boolean
  dockerRunning(): boolean
  credentialProxyTunnelReachable(): boolean
}

export interface PrereqResult {
  ok: boolean
  provider: Provider
  missing: readonly string[]
}
