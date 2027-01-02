import { spawn } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PersonalWorkspaceBroker, type PersonalRunOwner } from './workspace-broker.js'
import { createPrivateExecServerRelay, createPrivateWorkspaceMcp } from './workspace-mcp.js'

const owner: PersonalRunOwner = {
  teamId: 'team',
  userId: 'alice',
  accountId: 'account',
  channelId: 'channel',
  provider: 'claude-code',
  runId: 'run',
}

async function childReplies(config: string, requests: unknown[]) {
  const relay = JSON.parse(config).mcpServers.footag_broker as { command: string; args: string[] }
  const child = spawn(relay.command, relay.args, {
    env: { PATH: process.env['PATH'], ANTHROPIC_API_KEY: 'synthetic-only' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.end(requests.map(value => JSON.stringify(value)).join('\n') + '\n')
  let stdout = ''
  for await (const line of child.stdout) stdout += line.toString()
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as unknown)
}

it('uses a private single-owner relay and exposes only argv-only workspace execution', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ft-mcp-')))
  const controller = new AbortController()
  const calls: unknown[] = []
  const broker = new PersonalWorkspaceBroker(
    owner,
    {
      write: line => calls.push(JSON.parse(line)),
      lines: (async function* () {
        yield JSON.stringify({ id: 1, exitCode: 0, stdout: 'workspace fixture', stderr: '' })
      })(),
      close: () => undefined,
    },
    controller.signal,
  )
  try {
    const relay = await createPrivateWorkspaceMcp(dir, owner, broker, controller.signal)
    const decoded = JSON.parse(relay.config).mcpServers.footag_broker as {
      command: string
      args: string[]
    }
    expect(decoded.command).toBe('/usr/bin/env')
    expect(decoded.args[0]).toBe('-i')
    expect(relay.config).not.toContain('ANTHROPIC_API_KEY')
    const socketPath = decoded.args.at(-2)!
    const capability = decoded.args.at(-1)!
    expect((await stat(capability)).mode & 0o777).toBe(0o600)
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'other', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'workspace_exec', arguments: { argv: ['echo'], env: {} } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'workspace_exec',
          arguments: { argv: ['echo', 'fixture'] },
          _meta: { 'claudecode/toolUseId': 'toolu_offline', progressToken: 1 },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'workspace_exec', arguments: { argv: ['false'] }, _meta: 'invalid' },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'workspace_exec', arguments: { argv: ['false'] }, env: {} },
      },
    ]
    const replies = await childReplies(relay.config, requests)
    expect(JSON.stringify(replies)).toContain('workspace_exec')
    expect(JSON.stringify(replies)).toContain('Workspace request refused')
    expect(JSON.stringify(replies)).toContain('Workspace call refused')
    expect(JSON.stringify(replies)).toContain('workspace fixture')
    for (const id of [5, 6])
      expect(replies).toContainEqual({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'Workspace request refused' },
      })
    expect(calls).toEqual([{ id: 1, argv: ['echo', 'fixture'] }])
    await expect(childReplies(relay.config, requests)).resolves.toEqual([])
    await relay.close()
    await expect(stat(socketPath)).rejects.toThrow()
    await expect(stat(capability)).rejects.toThrow()
  } finally {
    controller.abort()
    await rm(dir, { recursive: true, force: true })
  }
})

it('relays raw Codex RPC only to the run’s verified stdio, with no local environment or reusable config', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ft-exec-')))
  const controller = new AbortController()
  const outgoing = Promise.withResolvers<string>()
  const calls: string[] = []
  const workspace = {
    write: (line: string) => {
      calls.push(line)
      outgoing.resolve('fixture-response')
    },
    lines: (async function* () {
      yield await outgoing.promise
    })(),
    close: () => undefined,
  }
  try {
    const relay = await createPrivateExecServerRelay(dir, workspace, controller.signal)
    const path = join(dir, 'environments.toml')
    const config = await readFile(path, 'utf8')
    expect(config).toContain('include_local = false')
    const args = JSON.parse(config.split('args = ')[1]!) as string[]
    const child = spawn('/usr/bin/env', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.write('fixture-rpc\n')
    let stdout = ''
    for await (const chunk of child.stdout) stdout += chunk.toString()
    child.stdin.end()
    expect(stdout).toBe('fixture-response\n')
    expect(calls).toEqual(['fixture-rpc'])
    await relay.close()
    await expect(stat(path)).rejects.toThrow()
    await writeFile(path, 'caller-owned config', { mode: 0o600 })
    await expect(createPrivateExecServerRelay(dir, workspace, controller.signal)).rejects.toThrow(
      'Private exec-server configuration refused',
    )
    expect(await readFile(path, 'utf8')).toBe('caller-owned config')
  } finally {
    controller.abort()
    await rm(dir, { recursive: true, force: true })
  }
})
