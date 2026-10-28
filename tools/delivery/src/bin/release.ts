#!/usr/bin/env node
// Entry point for `pnpm release`. Wires real effects, resolves the bump from argv, and cuts
// an annotated tag with generated notes. Exits non-zero when the release is refused.

import { readFileSync } from 'node:fs'
import { consoleLogger, createCommandRunner } from '../effects.js'
import { createRelease } from '../release.js'
import type { Bump } from '../version.js'

function resolveBump(argv: readonly string[]): Bump {
  if (argv.includes('--major')) return 'major'
  if (argv.includes('--minor')) return 'minor'
  return 'patch'
}

function seedVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const argv = process.argv.slice(2)
const outcome = createRelease(
  { run: createCommandRunner(), log: consoleLogger },
  {
    bump: resolveBump(argv),
    seedVersion: seedVersion(),
    publishGithubRelease: argv.includes('--github'),
  },
)
process.exit(outcome.status === 'refused' ? 1 : 0)
