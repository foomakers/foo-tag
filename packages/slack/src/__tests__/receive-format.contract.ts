import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const root = new URL('../../../../', import.meta.url)

function expectSuccess(...args: string[]): void {
  const run = spawnSync('pnpm', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: 'true', TURBO_TELEMETRY_DISABLED: '1' },
    timeout: 120_000,
  })
  if (run.error) throw run.error
  assert.equal(run.status, 0, (run.stdout + run.stderr).slice(-2500))
}

test('Q6-control checks a formatted Slack source', () => {
  expectSuccess('format:check', 'packages/slack/src/mention.ts')
})

test('Q6-source checks the actual receiver with the adopted formatter', () => {
  expectSuccess('format:check', 'packages/slack/src/receive.ts')
})

// The full gate runs Vitest. Keep this standalone contract outside its discovery pattern.
test('Q6-gate exits successfully for the worktree', () => {
  expectSuccess('quality-gate')
})
