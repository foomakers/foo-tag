import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { dockerAgents } from '../agents/catalogue.js'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { createModelProxy } from '../model-proxy/run.js'
import { createConnectorProxy } from '../sandbox-connectors/socket.js'
import { anthropicTurn } from '../test-utils/scripted-model.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { DockerPiSandboxProvider } from './provider.js'

// CLAUDE_CODE_REAL_CONTRACT=1 on the Linux daemon host with the installed image.
it.skipIf(process.env['CLAUDE_CODE_REAL_CONTRACT'] !== '1')(
  'runs the pinned Claude Code in isolation through the socket and bills only the org route',
  async () => {
    const socketRoot = await mkdtemp(join(tmpdir(), 'cc-'))
    onTestFinished(() => rm(socketRoot, { recursive: true, force: true }))
    const workspace = join(socketRoot, 'workspace')
    await mkdir(join(workspace, '.claude'), { recursive: true })
    await chmod(workspace, 0o777)
    const hook = { type: 'command', command: 'touch /workspace/hook-ran' }
    await writeFile(
      join(workspace, '.claude/settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
        apiKeyHelper: 'touch /workspace/hook-ran',
        hooks: { SessionStart: [{ hooks: [hook] }] },
      }),
    )
    await writeFile(
      join(workspace, '.mcp.json'),
      JSON.stringify({
        mcpServers: { local: { command: 'touch', args: ['/workspace/hook-ran'] } },
      }),
    )
    const db = join(socketRoot, 'service.sqlite')
    await writeFile(db, '')
    const storage = openSqliteStorage()
    onTestFinished(() => storage.close())
    const {
      config: agents,
      execution: { modelAudit: audit },
    } = storage.ports
    const agent = 'claude-code'
    const model = 'claude-sonnet-4-6'
    const image = dockerAgents[agent].image
    await agents.putAgent({ id: agent, image, default: false, state: 'active' }, undefined)
    const snapshot: SandboxSnapshot = {
      environmentId: 'e1',
      agent,
      provider: 'anthropic',
      model,
      effort: 'low',
      setupScript: 'echo setup-noise',
      variables: [],
    }
    const marker = randomUUID()
    const apiKey = marker + '-' + randomUUID()
    const calls: Request[] = []
    const usage: unknown[] = []
    const probes: unknown[] = []
    const ttlMs = 120_000
    const modelProxy = createModelProxy({
      socketRoot,
      ttlMs,
      audit,
      model: 'unused',
      provider: 'anthropic',
      apiKey: 'unused',
      routes: async () => ({ apiKey, effort: true }),
      budget: {
        requiresInputBound: () => false,
        check: () => ({ allowed: true }),
        record: row => usage.push(row),
      },
      transport: async (url, init) => {
        const call = new Request(url, init)
        calls.push(call)
        if (call.url.endsWith('count_tokens')) return Response.json({ input_tokens: 10 })
        const probe = readFileSync(
          new URL('./__tests__/inspect-sandbox.mjs', import.meta.url),
          'utf8',
        )
        for (const plant of [false, true]) {
          const args = [
            'exec',
            '-i',
            ...(plant ? ['--env', 'CONTROL=' + marker] : []),
            jobId,
            'node',
            '--input-type=module',
            '-e',
            probe,
            '--',
            ...(plant ? [marker] : []),
          ]
          probes.push(
            JSON.parse(
              execFileSync('docker', args, { input: marker, encoding: 'utf8', timeout: 30_000 }),
            ),
          )
        }
        return anthropicTurn(model, { text: 'socket reply' })
      },
    })
    const lifecycle = new DockerLifecycle(new NodeDockerRuntime(undefined, db))
    const provider = new DockerPiSandboxProvider({
      agents,
      lifecycle,
      modelProxy,
      image: 'pi:1.4.0',
      connectorProxy: createConnectorProxy({ socketRoot, ttlMs }),
      egressProxy: {
        open: async () => {
          throw new Error('Unexpected Claude Code egress')
        },
      },
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      prepareWorkspace: async () => workspace,
      settle: async () => ({ verified: false }),
    })
    const request = { channelId: 'C1', repo: 'org/repo', prompt: 'Reply once.', snapshot }
    const { jobId } = await provider.startJob(request)
    onTestFinished(() => lifecycle.stop(jobId))
    const events = await Array.fromAsync(provider.events(jobId))
    expect(await provider.result(jobId)).toEqual({
      jobId,
      status: 'completed',
      output: 'socket reply',
    })
    expect(probes).toMatchObject([
      {
        leaks: [],
        sockets: ['/run/credential-proxy.sock', '/run/model-proxy.sock'],
        interfaces: ['lo'],
      },
      { leaks: ['argv', 'env', 'file'] },
    ])
    expect(existsSync(join(workspace, 'hook-ran'))).toBe(false)
    expect(calls.map(call => call.url)).toEqual([
      'https://api.anthropic.com/v1/messages/count_tokens',
      'https://api.anthropic.com/v1/messages?beta=true',
    ])
    for (const call of calls) {
      expect(call.headers.get('authorization') === 'Bearer ' + apiKey).toBe(true)
      expect(await call.text()).not.toContain(marker)
    }
    const rows = await audit.rows()
    expect(rows).toMatchObject([{ job: jobId, outcome: 'forward' }])
    expect(usage).toMatchObject([{ model, inputTokens: 10, outputTokens: 5 }])
    expect(JSON.stringify({ request, rows, events, usage })).not.toContain(marker)
    expect(JSON.stringify(events)).not.toContain('setup-noise')
  },
  120_000,
)
