import { spawnPrivateNativeProcess } from './private-child.js'
import { lstat, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { NativeDomainSupervisor } from './native-domain-supervisor.js'
import { openDeployedPersonalRun, type PersonalProviderDeployment } from './provider-deployment.js'
import { claudeWorkspaceToolName } from './workspace-mcp.js'
import type { PersonalRunOwner } from './workspace-broker.js'

const owner: PersonalRunOwner = {
  teamId: 't',
  userId: 'alice',
  accountId: 'a',
  channelId: 'c',
  provider: 'claude-code',
  runId: 'run',
}
const signal = () => new AbortController().signal

async function fixture(logout = true, statusHome?: string) {
  const dir = await realpath(await mkdtemp('/tmp/ft-deploy-'))
  const root = join(dir, 'private'),
    workspaceDir = join(dir, 'repo'),
    binary = join(dir, 'synthetic-claude')
  await mkdir(root, { mode: 0o700 })
  await mkdir(workspaceDir, { mode: 0o700 })
  const initialized = JSON.stringify({
    type: 'system',
    subtype: 'init',
    tools: [claudeWorkspaceToolName],
    permissionMode: 'default',
    mcp_servers: [{ name: 'footag_broker', status: 'connected' }],
  })
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false })
  await writeFile(
    binary,
    `#!${process.execPath}\nconst a=process.argv.slice(2); if(a.join(' ')==='--version') console.log('2.1.358 (Claude Code)'); else if(a.join(' ')==='auth status') console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',configDirectory:${statusHome === undefined ? 'process.env.CLAUDE_CONFIG_DIR' : JSON.stringify(statusHome)}})); else if(a.join(' ')==='auth logout') { if (!${logout}) process.exit(1); } else if(a[0]==='-p') { process.stdin.resume(); process.stdin.on('end',()=>{ console.log(${JSON.stringify(initialized)}); console.log(${JSON.stringify(result)}); }); } else process.exit(1);`,
    { mode: 0o700 },
  )
  const calls: string[] = []
  let approved = true
  let home = ''
  const runtime = new FakeDockerRuntime()
  const supervisor = new NativeDomainSupervisor(root, {
    launch: (_owner, options) => spawnPrivateNativeProcess(options),
    verify: async () => true,
    stop: async () => {
      calls.push('stop')
      return true
    },
  })
  const deployment: PersonalProviderDeployment = {
    supervisor,
    lifecycle: new DockerLifecycle(runtime),
    approvedProviders: ['claude-code'],
    providerApproved: async () => approved,
    prepare: async request => {
      calls.push('prepare')
      return {
        owner: request,
        provider: 'claude-code',
        binary,
        model: 'synthetic',
        workspaceDir,
        workspaceImage: 'sha256:' + 'a'.repeat(64),
        terminal: async lease => {
          expect('confirmCleanup' in lease).toBe(false)
          home = lease.home
          return {
            owner: request,
            binary,
            home,
            login: async () => {
              calls.push('login')
              return true
            },
          }
        },
      }
    },
  }
  return {
    dir,
    deployment,
    calls,
    runtime,
    home: () => home,
    revoke: () => {
      approved = false
    },
  }
}

it('composes a native private domain and one brokered workspace, with fresh login and cleanup', async () => {
  const f = await fixture()
  try {
    const run = await openDeployedPersonalRun(f.deployment, owner, signal())
    expect(run).toBeDefined()
    expect(f.calls).toEqual(['prepare', 'login'])
    expect(
      await openDeployedPersonalRun(f.deployment, { ...owner, runId: 'other' }, signal()),
    ).toBeUndefined()
    expect(await run?.run('synthetic prompt', signal())).toBe(true)
    expect(await run?.run('second prompt', signal())).toBe(false)
    expect(await run?.disconnect()).toBe(true)
    expect(await run?.disconnect()).toBe(true)
    expect(f.runtime.running).toEqual([])
    await expect(lstat(f.home())).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.calls.filter(call => call === 'stop')).toHaveLength(1)
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

it('refuses unavailable provider or approval before any workspace or native sign-in', async () => {
  const f = await fixture()
  try {
    expect(
      await openDeployedPersonalRun(f.deployment, { ...owner, provider: 'codex' }, signal()),
    ).toBeUndefined()
    f.revoke()
    expect(await openDeployedPersonalRun(f.deployment, owner, signal())).toBeUndefined()
    expect(f.calls).toEqual([])
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

it('refuses native Claude status from a configuration directory outside the private lease', async () => {
  const f = await fixture(true, '/different-session')
  try {
    expect(await openDeployedPersonalRun(f.deployment, owner, signal())).toBeUndefined()
    expect(f.calls).toEqual(['prepare', 'login', 'stop'])
    expect(f.runtime.created).toEqual([])
    await expect(lstat(f.home())).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

it('rechecks provider approval before run and still cleans up private native custody', async () => {
  const f = await fixture()
  try {
    const run = await openDeployedPersonalRun(f.deployment, owner, signal())
    f.revoke()
    expect(await run?.run('refused', signal())).toBe(false)
    expect(await run?.disconnect()).toBe(true)
    expect(f.runtime.running).toEqual([])
    await expect(lstat(f.home())).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

it('refuses mismatched prepared member and mutable workspace image before login', async () => {
  const f = await fixture()
  try {
    const prepare = f.deployment.prepare
    const wrong = {
      ...f.deployment,
      prepare: async (request: PersonalRunOwner, active: AbortSignal) => {
        const value = await prepare(request, active)
        return value && { ...value, owner: { ...request, userId: 'wrong' } }
      },
    }
    expect(await openDeployedPersonalRun(wrong, owner, signal())).toBeUndefined()
    const mutable = {
      ...f.deployment,
      prepare: async (request: PersonalRunOwner, active: AbortSignal) => {
        const value = await prepare(request, active)
        return value && { ...value, workspaceImage: 'latest' }
      },
    }
    await expect(openDeployedPersonalRun(mutable, owner, signal())).rejects.toThrow(
      'Private native run refused',
    )
    expect(f.calls).not.toContain('login')
    expect(f.calls).toContain('stop')
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

it('keeps the durable member/provider lock when native logout is unconfirmed even after local home removal', async () => {
  const f = await fixture(false)
  try {
    const run = await openDeployedPersonalRun(f.deployment, owner, signal())
    expect(run).toBeDefined()
    expect(await run?.disconnect()).toBe(false)
    await expect(lstat(f.home())).rejects.toMatchObject({ code: 'ENOENT' })
    const restarted = new NativeDomainSupervisor(join(f.dir, 'private'), {
      launch: (_owner, options) => spawnPrivateNativeProcess(options),
      verify: async () => true,
      stop: async () => true,
    })
    expect(
      await restarted.acquire({ ...owner, runId: 'after-restart' }, join(f.dir, 'repo'), signal()),
    ).toBeUndefined()
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})

it('composes Codex from the approved synthetic member grant and native process without ambient credentials', async () => {
  const f = await fixture()
  const codexOwner = { ...owner, provider: 'codex' } as const
  try {
    const binary = join(f.dir, 'synthetic-codex')
    const replies = [
      { id: 0, result: {} },
      { id: 1, error: { code: -32600, message: 'unknown environment id `local`' } },
      { id: 2, result: { cwd: 'file:///workspace' } },
      {
        id: 3,
        result: {
          thread: {
            id: 'thread',
            modelProvider: 'openai_chatgpt_plan',
            ephemeral: true,
            environments: [
              {
                environmentId: 'workspace',
                cwd: '/workspace',
                runtimeWorkspaceRoots: ['/workspace'],
              },
            ],
          },
        },
      },
      { id: 4, result: { turn: { id: 'turn' } } },
      {
        method: 'turn/completed',
        params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
      },
    ]
    await writeFile(
      binary,
      `#!${process.execPath}\nconst fs=require('node:fs'); if(process.argv[2]==='--version') {console.log('codex-cli 0.180.0'); process.exit(0)}; if(process.env.ACCESS_TOKEN!=='synthetic-only'||!fs.readFileSync(process.env.HOME+'/environments.toml','utf8').includes('include_local = false')) process.exit(1);const replies=${JSON.stringify(replies)};const lines=require('node:readline').createInterface({input:process.stdin});lines.on('line',line=>{const r=JSON.parse(line); if(typeof r.id==='number'){console.log(JSON.stringify(replies[r.id]));if(r.id===4){console.log(JSON.stringify(replies[5]));lines.close();process.stdin.destroy();}}});`,
      { mode: 0o700 },
    )
    let home = '',
      revoked = 0
    const deployment: PersonalProviderDeployment = {
      ...f.deployment,
      approvedProviders: ['codex'],
      prepare: async request => ({
        owner: request,
        provider: 'codex',
        binary,
        model: 'synthetic',
        workspaceDir: join(f.dir, 'repo'),
        workspaceImage: 'sha256:' + 'a'.repeat(64),
        appVersion: '0.1.0',
        signIn: lease => async requested => {
          expect(requested).toEqual(codexOwner)
          home = lease.home
          return {
            accountId: 'synthetic',
            registration: { accountId: 'synthetic', clientId: 'synthetic' },
            expiresAt: Date.now() + 60_000,
            start: async (launch, active) =>
              (await launch(
                ['app-server', '--listen', 'stdio://'],
                { ACCESS_TOKEN: 'synthetic-only' },
                active,
              )) === 'completed',
            disconnect: async () => {
              revoked++
              return 'revoked'
            },
          }
        },
      }),
    }
    const run = await openDeployedPersonalRun(deployment, codexOwner, signal())
    expect(run).toBeDefined()
    expect(await run?.run('synthetic offline prompt', signal())).toBe(true)
    expect(await run?.disconnect()).toBe(true)
    expect(revoked).toBe(1)
    expect(f.runtime.running).toEqual([])
    await expect(lstat(home)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(f.dir, { recursive: true, force: true })
  }
})
