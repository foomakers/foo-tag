import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryObjectStore } from '@learnn/integrity'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { assert, expect, it, onTestFinished } from 'vitest'
import { savePatch, type PatchService } from '../repository-workspace/save-patch.js'
import {
  AnthropicManagedAgentsSdk,
  type FetchInit,
  type FetchLike,
} from './anthropic-managed-agents.js'
import { ManagedAgentsSandboxProvider } from './provider.js'

const thread = { teamId: 'T', channelId: 'C', threadTs: '1.1' }
const request = {
  requester: { ...thread, userId: 'U' },
  channelId: thread.channelId,
  repo: 'org/app',
  prompt: 'do the work',
  keep: { key: 'T/C/1.1', minutes: 10 },
}
const session = 'sesn_1'
const content = (text: string) => [{ type: 'text', text }]
const idle = { type: 'session.status_idle', stop_reason: { type: 'end_turn' } }
const work = [{ type: 'agent.message', content: content('done') }, idle]

/** Simulate only the service's fixed Bash step, in a disposable, locally authored repository. */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'managed-patch-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  const outputs = join(root, 'outputs')
  for (const dir of [cwd, outputs, join(root, 'uploads')]) mkdirSync(dir)
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=a@b.test', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    })
  const write = (name: string, data: string) => writeFileSync(join(cwd, name), data)
  git('init', '-q', '--template=')
  write('.gitignore', '*.log\n')
  for (const name of ['edit', '.env', 'tracked.log']) write(name, 'base\n')
  git('add', '-f', '.')
  git('commit', '-qm', 'base')
  const execute = (command: string) =>
    spawnSync('/bin/bash', ['-c', command.replaceAll('/mnt/session', root)], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 5000,
    })
  return { root, cwd, outputs, git, write, execute, baseCommit: git('rev-parse', 'HEAD').trim() }
}

function api(box: ReturnType<typeof workspace>, fault: string) {
  const history: object[] = []
  const sent: string[] = []
  const atWork: string[] = []
  const resources: object[] = []
  const scopes: string[] = []
  const downloaded: string[] = []
  const uploads: string[] = []
  let interrupted = false
  const add = (event: object) => history.push({ id: 'e' + history.length, ...event })
  const answer = (text: string) => {
    sent.push(text)
    if (text === request.prompt) {
      atWork.push(readFileSync(join(box.cwd, 'edit'), 'utf8'))
      if (fault === 'running') return add({ type: 'session.status_running' })
      return work.forEach(add)
    }
    const command = text.slice(text.indexOf('\n\n') + 2)
    if (fault !== 'claim only' && (fault !== 'running' || interrupted)) {
      const { status, stdout } = box.execute(command)
      const id = 'cmd' + history.length
      add({ id, type: 'agent.tool_use', name: 'bash', input: { command } })
      add({
        type: 'agent.tool_result',
        tool_use_id: id,
        is_error: status !== 0,
        content: content(stdout.replaceAll(box.root, '/mnt/session')),
      })
    }
    add({ type: 'agent.message', content: content('step succeeded') })
    add(idle)
  }
  const files = new Map<string, string>()
  function list(url: URL) {
    scopes.push(url.searchParams.get('scope_id') ?? '')
    const scope = { type: 'session', id: fault === 'foreign session' ? 'sesn_2' : session }
    const data = readdirSync(box.outputs).map((filename, i) => {
      const id = 'file_' + i
      const body = readFileSync(join(box.outputs, filename), 'utf8')
      files.set(id, body)
      return {
        id,
        type: 'file',
        filename,
        scope,
        downloadable: true,
        size_bytes: Buffer.byteLength(body),
      }
    })
    return Response.json({
      data: fault === 'delayed' && scopes.length === 1 ? [] : data,
      next_page: null,
    })
  }
  async function fileRequest(url: URL, init?: FetchInit) {
    const { pathname } = url
    if (init?.body instanceof FormData) {
      uploads.push(await (init.body.get('file') as File).text())
      return Response.json({ id: 'file_upload' })
    }
    if (pathname === '/v1/files') {
      expect(new Headers(init?.headers).get('anthropic-beta')).toContain(
        'managed-agents-2026-04-01',
      )
      return list(url)
    }
    if (pathname.endsWith('/content')) {
      downloaded.push(pathname)
      const body = files.get(pathname.split('/')[3]!)!
      return new Response(fault === 'corrupt download' ? body.replaceAll('edit', 'file') : body)
    }
    return Response.json({})
  }
  const fetch: FetchLike = async (href, init) => {
    const url = new URL(href)
    const { pathname } = url
    if (pathname.startsWith('/v1/files')) return fileRequest(url, init)
    if (pathname.endsWith('/stream'))
      return new Response(work.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    if (init?.method !== 'POST')
      return Response.json({
        data: url.searchParams.has('types[]') ? [] : history,
        next_page: null,
      })
    const body = JSON.parse(String(init.body))
    if (pathname === '/v1/sessions') {
      resources.push(...body.resources)
      const mount = body.resources.find((r: { type: string }) => r.type === 'file')
      if (mount) {
        box.git('checkout', '-q', '--detach', box.baseCommit)
        const body = uploads[0]!
        writeFileSync(
          join(box.root, 'uploads', mount.mount_path),
          fault === 'corrupt mount' ? body.replace('private', 'changed') : body,
        )
      }
      return Response.json({ id: session })
    }
    const event = body.events[0]
    add(event)
    if (event.type === 'user.message') answer(event.content[0].text)
    else {
      expect(event.type).toBe('user.interrupt')
      interrupted = true
      add(idle)
    }
    return Response.json({})
  }
  return { fetch, resources, sent, atWork, scopes, downloaded, uploads }
}

function setup(fault = '', mode = 'history') {
  const box = workspace()
  const remote = api(box, fault)
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const store = new InMemoryObjectStore()
  if (fault === 'failed readback') store.get = async () => undefined
  const reports: unknown[] = []
  const patches: PatchService = {
    store,
    patches: ports.execution.patches,
    integrity: ports.integrity,
    retentionDays: 7,
    maxBytes: fault === 'oversize' ? 1 : 4096,
    report: async (target, outcome) => void reports.push({ target, outcome }),
  }
  const sdk = new AnthropicManagedAgentsSdk({
    apiKey: 'fixture',
    agentId: 'agent',
    environmentId: 'env',
    fetch: remote.fetch,
  })
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    patches,
    resolveMount: async () => ({ commit: box.git('rev-parse', 'HEAD').trim(), skills: [] }),
    ...(mode === 'history' && {
      continuation: { shouldYield: () => false, save: async () => {} },
    }),
  })
  return { ...box, ...remote, provider, store, patches, reports }
}

it('captures a kept session once on stop against its original base, excluding ignored and .env* paths', async () => {
  const run = setup('delayed')
  const { provider, git, write, baseCommit, reports, store, scopes } = run
  const { jobId } = await provider.startJob(request)
  write('edit', 'committed\n')
  git('commit', '-qam', 'local')
  write('added', 'new\n')
  mkdirSync(join(run.cwd, 'sub'))
  write('sub/.env.test', 'secret\n')
  for (const name of ['.env', '.env.local', 'tracked.log', 'other.log']) write(name, 'secret\n')
  await Array.fromAsync(provider.events(jobId))
  expect(await provider.result(jobId)).toMatchObject({ kept: {}, output: 'done' })
  expect(run.sent).toEqual([request.prompt])
  expect(reports).toEqual([])
  await Promise.all([provider.stop(jobId), provider.stop(jobId)])
  expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
  expect(scopes.length).toBeGreaterThan(1)
  expect(new Set(scopes)).toEqual(new Set([session]))
  expect(store.objects.size).toBe(1)
  const [{ outcome }] = reports as [{ outcome: { name: string; expiresAt: number } }]
  expect(await run.patches.patches.get('T', 'C', outcome.name)).toMatchObject({
    repo: request.repo,
    baseCommit,
    expiresAt: outcome.expiresAt,
  })
  const [body] = store.objects.values()
  expect(body).toContain('a/edit')
  expect(body).toContain('b/added')
  expect(body).not.toMatch(/\.env|\.log|secret/)
  expect(run.sent).toHaveLength(2)
})

it.each(['stream', 'history'])('captures a completed one-shot skill once (%s)', async mode => {
  const { provider, write, reports, store, sent } = setup('', mode)
  const { keep, ...skill } = request
  write('edit', 'skill changes\n')
  const { jobId } = await provider.startJob({ ...skill, thread: keep.key })
  await Array.fromAsync(provider.events(jobId))
  expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
  expect(await provider.result(jobId)).toEqual({ jobId, status: 'completed', output: 'done' })
  await provider.stop(jobId)
  expect(sent).toHaveLength(2)
  expect(reports).toHaveLength(1)
  expect(store.objects.size).toBe(1)
})

it('saves a changed active session exactly once even when stopped again', async () => {
  const { provider, write, reports, store } = setup('running')
  const { jobId } = await provider.startJob(request)
  write('edit', 'active\n')
  await provider.stop(jobId)
  await provider.stop(jobId)
  expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
  expect(store.objects.size).toBe(1)
  expect(await provider.result(jobId)).toMatchObject({ status: 'stopped', output: '' })
})

it('warns on a failed live interrupt and captures only after a successful retry', async () => {
  const { provider, write, reports, store } = setup('running')
  const { jobId } = await provider.startJob(request)
  write('edit', 'active\n')
  const interrupt = provider.interruptSession.bind(provider)
  provider.interruptSession = async () => {
    throw new Error('interrupt failed')
  }
  await expect(provider.stop(jobId)).rejects.toThrow()
  expect(reports).toEqual([{ target: thread, outcome: { status: 'failed' } }])
  expect(store.objects.size).toBe(0)
  provider.interruptSession = interrupt
  await provider.stop(jobId)
  expect(reports.at(-1)).toMatchObject({ target: thread, outcome: { status: 'saved' } })
  expect(store.objects.size).toBe(1)
})

it('checks a clean workspace and leaves it silent', async () => {
  const { provider, sent, reports, store } = setup()
  const { jobId } = await provider.startJob(request)
  await provider.stop(jobId)
  expect(sent).toHaveLength(2)
  expect(reports).toEqual([])
  expect(store.objects.size).toBe(0)
})

it.each(['foreign session', 'corrupt download', 'failed readback', 'claim only', 'oversize'])(
  'reports an active stop as not saved on %s',
  async fault => {
    const { provider, write, reports, downloaded, store } = setup(fault)
    const { jobId } = await provider.startJob(request)
    write('edit', 'changed\n')
    await provider.stop(jobId)
    expect(reports).toEqual([{ target: thread, outcome: { status: 'failed' } }])
    if (fault === 'foreign session') expect(downloaded).toEqual([])
    if (fault !== 'failed readback') expect(store.objects.size).toBe(0)
  },
)

async function restore(fault = '', mode = 'history') {
  const run = setup(fault, mode)
  const { git, write, patches, baseCommit } = run
  write('edit', 'private patch text\n')
  const patch = git('diff', '--binary')
  git('restore', 'edit')
  git('commit', '--allow-empty', '-qm', 'later')
  const saved = await savePatch(patches, {
    ...thread,
    repo: request.repo,
    patch,
    baseCommit,
    runId: 'first',
  })
  assert(saved.status === 'saved')
  if (fault === 'conflict') write('edit', 'conflict\n')
  if (fault === 'tampered') run.store.get = async () => 'tampered'
  const start = () => run.provider.startJob({ ...request, patch: { name: saved.name, baseCommit } })
  return { ...run, start, patch }
}

it.each(['stream', 'history'])(
  'mounts the verified patch on its base and applies before work (%s)',
  async mode => {
    const run = await restore('', mode)
    const { jobId, restored } = await run.start()
    expect(restored).toEqual({ state: 'new-sandbox', commit: run.baseCommit })
    expect(run.uploads).toEqual([run.patch])
    expect(run.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'github_repository',
          checkout: { type: 'commit', sha: run.baseCommit },
        }),
        expect.objectContaining({
          type: 'file',
          file_id: 'file_upload',
          mount_path: expect.stringMatching(/^\//),
        }),
      ]),
    )
    expect(run.sent.join(' ')).not.toContain('private patch text')
    expect(run.atWork).toEqual(['private patch text\n'])
    await Array.fromAsync(run.provider.events(jobId))
    expect(await run.provider.result(jobId)).toMatchObject({ output: 'done', status: 'completed' })
  },
)

it.each(['claim only', 'conflict', 'tampered', 'corrupt mount'])(
  'refuses restore on %s, preserving the object',
  async fault => {
    const run = await restore(fault)
    await expect(run.start()).rejects.toThrow()
    expect(run.uploads).toEqual(fault === 'tampered' ? [] : [run.patch])
    expect(run.atWork).toEqual([])
    expect(run.provider.has(session)).toBe(false)
    expect([...run.store.objects.values()]).toEqual([run.patch])
  },
)
