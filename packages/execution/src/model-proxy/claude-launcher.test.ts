import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { modelCommand } from './command.js'

it('starts only bare Claude Code with the run capability, fixed local tools and isolated settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cc-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const fake = `#!${process.execPath}
    const setup = require('node:fs').readFileSync('ready', 'utf8')
    console.log(JSON.stringify({ setup, args: process.argv.slice(2), env: process.env }))
  `
  await writeFile(join(root, 'claude'), fake, { mode: 0o700 })
  await writeFile(join(root, 'pi'), '#!/bin/sh\necho "{}"\n', { mode: 0o700 })
  const socket = { hostPath: join(root, 'socket'), containerPath: '/run/model-proxy.sock' }
  const model = 'claude-sonnet-4-6'
  const settings: SandboxSnapshot = {
    environmentId: 'env',
    agent: 'claude-code',
    provider: 'anthropic',
    model,
    effort: 'low',
    setupScript: 'printf "$GREETING" > ready; echo setup-noise; echo setup-noise >&2',
    variables: [
      { name: 'GREETING', value: 'hello' },
      { name: 'PATH', value: 'override:' + root + ':/bin' },
      ...[
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CONFIG_DIR',
        'CLAUDE_CODE_USE_BEDROCK',
        'NODE_OPTIONS',
        'HOME',
      ].map(name => ({ name, value: 'override' })),
    ],
  }
  const command = modelCommand({ model, socket, token: 'run-only' }, ['.pi/skills/x'], settings)
  const { stdout, stderr } = await promisify(execFile)(process.execPath, command.slice(1), {
    cwd: root,
    env: { HOME: root, PATH: root + ':/bin' },
    timeout: 5000,
  })
  expect(stdout + stderr).not.toMatch(/setup-noise|override/)
  const { args, env, setup } = JSON.parse(stdout)
  expect(setup).toBe('hello')
  expect(env).toMatchObject({
    ANTHROPIC_BASE_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
    ANTHROPIC_API_KEY: 'run-only',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  })
  expect(args).toEqual(
    expect.arrayContaining([
      '-p',
      '--verbose',
      '--bare',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
    ]),
  )
  for (const [flag, value] of Object.entries({
    '--input-format': 'stream-json',
    '--output-format': 'stream-json',
    '--setting-sources': '',
    '--tools': 'Read,Write,Edit,Glob,Grep',
    '--permission-mode': 'acceptEdits',
    '--model': model,
    '--effort': 'low',
  }))
    expect(args[args.indexOf(flag) + 1]).toBe(value)
  expect(args).not.toContain('run-only')
})
