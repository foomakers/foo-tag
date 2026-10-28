#!/usr/bin/env node
// Entry point for `pnpm deploy:rollback`. Resolves the previous tag and redeploys it with the
// same deploy mechanics and fail-closed guards.

import {
  resolveBuildCommand,
  resolveProviderFromEnv,
  resolveStartCommand,
  resolveStopCommand,
} from '../config.js'
import { consoleLogger, createCommandRunner, createProbes } from '../effects.js'
import { runRollback } from '../rollback.js'

const run = createCommandRunner()
const env = process.env
const outcome = runRollback(
  { run, log: consoleLogger, probes: createProbes(run) },
  {
    provider: resolveProviderFromEnv(env),
    buildCommand: resolveBuildCommand(env),
    stopCommand: resolveStopCommand(env),
    startCommand: resolveStartCommand(env),
  },
)
process.exit(outcome.status === 'refused' ? 1 : 0)
