import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { PluginSkill } from '../repository-workspace/skill-validator.js'
import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

const plugin = (name: string): PluginSkill => ({
  ...{ repo: 'acme/skills', commit: 'a'.repeat(40), plugin: 'flow', name, dir: `p/skills/${name}` },
})
const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }

async function setup(
  plugins: PluginSkill[],
  unreadable: string[] = [],
  reservedSkillNames: string[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), 'pp-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const [workspace, copied] = [join(root, 'job'), join(root, 'plugins')] as const
  await mkdir(workspace)
  const runtime = new FakeDockerRuntime()
  const told: string[][] = []
  let copies = 0
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({
      commit: 'c0ffee',
      skills: ['.claude/skills/own/SKILL.md'],
      reservedSkillNames: [...reservedSkillNames],
      plugins,
    }),
    prepareWorkspace: async () => workspace,
    copyPlugins: async (skills, mounted) => {
      copies++
      if (!mounted) await mkdir(copied)
      if (skills.length) await writeFile(join(copied, 'x'), 'x')
      return {
        dir: copied,
        ready: skills.filter(s => !unreadable.includes(s.name)),
        leftOut: skills.filter(s => unreadable.includes(s.name)),
      }
    },
    onLeftOut: async (_, skills) => void told.push(skills.map(s => s.name)),
    // The save is never confirmed, so the workspace stays.
    settle: async () => ({ verified: false }),
    image: 'learnn/pi:1.4.0',
    stopTimeoutMs: 50,
  })
  return { provider, runtime, told, copied, workspace, copies: () => copies }
}

const skillsOf = (command: readonly string[] = []) =>
  command.flatMap((arg, i) => (arg === '--skill' ? [command[i + 1]] : []))

it('mounts the copy read-only outside the clone and passes its paths after the repository ones', async () => {
  const { provider, runtime, copied, workspace } = await setup([plugin('notes')])
  const { jobId } = await provider.startJob(request)
  const mounts = runtime.created[0]!.args.filter(a => a.startsWith('type=bind'))
  expect(mounts).toContain(`type=bind,src=${copied},dst=/plugins,readonly,bind-recursive=disabled`)
  expect(mounts.filter(m => !m.includes('readonly'))).toEqual([
    `type=bind,src=${workspace},dst=/workspace,bind-recursive=disabled`,
  ])
  expect(skillsOf(runtime.commands.get(jobId))).toEqual([
    '/workspace/.claude/skills/own/SKILL.md',
    '/plugins/acme/skills/p/skills/notes/SKILL.md',
  ])
  await provider.stop(jobId)
  expect(existsSync(copied)).toBe(false)
  expect(existsSync(workspace)).toBe(true)
})

it('starts without what it could not read and says so', async () => {
  const { provider, runtime, told } = await setup([plugin('notes'), plugin('old')], ['old'])
  const { jobId } = await provider.startJob(request)
  expect(told).toEqual([['old']])
  expect(skillsOf(runtime.commands.get(jobId))).toHaveLength(2)
  await provider.stop(jobId)
})

it('does not start to run a skill it could not read, and leaves no copy behind', async () => {
  const { provider, runtime, copied } = await setup([plugin('old')], ['old'])
  await expect(provider.startJob({ ...request, pluginSkill: 'old' })).rejects.toThrow(
    'Plugin skill',
  )
  expect(runtime.created).toEqual([])
  expect(existsSync(copied)).toBe(false)
})

it('removes the copy when the container cannot start', async () => {
  const { provider, runtime, copied } = await setup([plugin('notes')])
  runtime.createError = new Error('no image')
  await expect(provider.startJob(request)).rejects.toThrow('no image')
  expect(existsSync(copied)).toBe(false)
})

it('copies and mounts nothing without plugins', async () => {
  const { provider, runtime, copies } = await setup([])
  const { jobId } = await provider.startJob(request)
  expect(copies()).toBe(0)
  expect(runtime.created[0]!.args.join()).not.toContain('/plugins')
  await provider.stop(jobId)
})

it('refreshes plugin files between runs without replacing the working tree', async () => {
  const plugins = [plugin('notes')]
  const { provider, runtime, copied } = await setup(plugins)
  const keep = { key: 't', minutes: 5 }
  const { jobId: sandboxId } = await provider.startJob({ ...request, keep })
  runtime.pis.get(sandboxId)!.settle()
  await Array.fromAsync(provider.events(sandboxId))
  plugins.length = 0
  // A new timeout applies to the next container, not to this mount.
  const resume = { ...keep, minutes: 0, resume: { sandboxId } }
  const next = await provider.startJob({ ...request, keep: resume })
  try {
    expect(next.restored?.state).toBe('same-sandbox')
    expect(skillsOf(runtime.commands.get(sandboxId))).toEqual([
      '/workspace/.claude/skills/own/SKILL.md',
    ])
    expect(existsSync(copied)).toBe(true)
    expect(existsSync(join(copied, 'x'))).toBe(false)
  } finally {
    await provider.stop(next.jobId)
  }
  expect(existsSync(copied)).toBe(false)
})

it('enables a plugin in the original mount of a sandbox started without plugins', async () => {
  const plugins: PluginSkill[] = []
  const { provider, runtime, copied } = await setup(plugins)
  const keep = { key: 't', minutes: 5 }
  const { jobId: sandboxId } = await provider.startJob({ ...request, keep })
  runtime.pis.get(sandboxId)!.settle()
  await Array.fromAsync(provider.events(sandboxId))
  plugins.push(plugin('notes'))
  const next = await provider.startJob({ ...request, keep: { ...keep, resume: { sandboxId } } })
  try {
    expect(next.restored?.state).toBe('same-sandbox')
    expect(existsSync(join(copied, 'x'))).toBe(true)
    expect(skillsOf(runtime.commands.get(sandboxId))).toContain(
      '/plugins/acme/skills/p/skills/notes/SKILL.md',
    )
  } finally {
    await provider.stop(next.jobId)
  }
})

it('keeps names reserved by the pinned clone when the upstream skills change', async () => {
  const plugins: PluginSkill[] = []
  const names = ['existing', 'broken']
  const { provider, runtime, copies } = await setup(plugins, [], names)
  const keep = { key: 't', minutes: 5 }
  const { jobId: sandboxId } = await provider.startJob({ ...request, keep })
  runtime.pis.get(sandboxId)!.settle()
  await Array.fromAsync(provider.events(sandboxId))
  names.length = 0
  plugins.push(plugin('existing'), plugin('broken'))
  const next = await provider.startJob({ ...request, keep: { ...keep, resume: { sandboxId } } })
  try {
    expect(next.restored?.state).toBe('same-sandbox')
    expect(skillsOf(runtime.commands.get(sandboxId))).toEqual([
      '/workspace/.claude/skills/own/SKILL.md',
    ])
    expect(copies()).toBe(1)
  } finally {
    await provider.stop(next.jobId)
  }
})
