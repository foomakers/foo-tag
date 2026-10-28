// Real effects wired to the host: a spawnSync CommandRunner, filesystem/runtime probes, and a
// console logger. Kept out of the orchestrators so the logic stays pure and injectable.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { CommandResult, CommandRunner, Logger, PrereqProbes } from './types.js'

export function createCommandRunner(): CommandRunner {
  return (cmd, args): CommandResult => {
    const r = spawnSync(cmd, [...args], { encoding: 'utf8' })
    return {
      code: r.status ?? 1,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
    }
  }
}

export const consoleLogger: Logger = {
  info: message => process.stdout.write(`${message}\n`),
  error: message => process.stderr.write(`${message}\n`),
}

export function createProbes(run: CommandRunner): PrereqProbes {
  return {
    envFilePresent: () => existsSync('.env'),
    dockerRunning: () => run('docker', ['info']).code === 0,
    credentialProxyTunnelReachable: () => existsSync(process.env['CREDENTIAL_PROXY_SOCKET'] ?? ''),
  }
}
