#!/usr/bin/env node
// Entry point for `pnpm deploy`. Wires real effects, resolves the sandbox provider and the
// restart commands from the environment, then deploys the tagged checkout to the host.

import {
  resolveBuildCommand,
  resolveProviderFromEnv,
  resolveStartCommand,
  resolveStopCommand,
} from '../config.js'
import { runDeploy } from '../deploy.js'
import { consoleLogger, createCommandRunner, createProbes } from '../effects.js'

const run = createCommandRunner()
const env = process.env
const outcome = runDeploy(
  { run, log: consoleLogger, probes: createProbes(run) },
  {
    provider: resolveProviderFromEnv(env),
    buildCommand: resolveBuildCommand(env),
    stopCommand: resolveStopCommand(env),
    startCommand: resolveStartCommand(env),
  },
)
process.exit(outcome.status === 'refused' ? 1 : 0)
