import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import { sharedPersonalDeployment } from './shared-deployment.js'
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof fs>()
  return { ...original, lstat: vi.fn(original.lstat) }
})

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp('/tmp/ft-shared-bind-'))
  const [privateRoot, channelStateRoot, first, second] = ['private', 'journal', 'a', 'b'].map(
    name => join(root, name),
  ) as [string, string, string, string]
  for (const path of [privateRoot, channelStateRoot, first, second])
    await fs.mkdir(path, { mode: 0o700 })
  const config = {
    privateRoot,
    channelStateRoot,
    channels: [first, second].map((workspaceDir, index) => ({
      teamId: 't',
      channelId: String(index),
      repo: 'org/repo',
      workspaceDir,
      workspaceImage: 'sha256:' + 'a'.repeat(64),
    })),
    boundary: { image: 'sha256:' + 'b'.repeat(64), egress: 'none' as const },
    lifecycle: new DockerLifecycle(new FakeDockerRuntime()),
    approved: async () => false,
  }
  return { root, first, second, privateRoot, channelStateRoot, config }
}

it.each(['channel', 'private', 'journal'] as const)(
  'refuses two canonical paths aliasing the same directory inode (%s)',
  async kind => {
    const f = await fixture()
    const original = (await vi.importActual<typeof fs>('node:fs/promises')).lstat
    try {
      const source =
        kind === 'channel' ? f.first : kind === 'private' ? f.privateRoot : f.channelStateRoot
      const alias = vi
        .mocked(fs.lstat)
        .mockImplementation(((path, opts) =>
          original(path === f.second ? source : path, opts)) as typeof fs.lstat)
      await expect(sharedPersonalDeployment(f.config)).rejects.toThrow('overlap')
      expect(alias).toHaveBeenCalled()
    } finally {
      vi.mocked(fs.lstat).mockImplementation(original)
      await fs.rm(f.root, { recursive: true, force: true })
    }
  },
)

it('refuses a nested bind alias and a child mount under any managed root', async () => {
  const { physicalDirectory, bindingsOverlap } = await import('./shared-directory-binding.js')
  const inventory =
    '1 0 8:1 / / rw - ext4 /dev/test rw\n2 1 8:1 /data/a/sub /data/b rw - ext4 /dev/test rw'
  const physicalA = physicalDirectory('/data/a', inventory)
  const physicalB = physicalDirectory('/data/b', inventory)
  expect(
    bindingsOverlap(
      { path: '/data/a', dev: 1n, ino: 7n, physical: physicalA },
      { path: '/data/b', dev: 1n, ino: 8n, physical: physicalB },
    ),
  ).toBe(true)
  expect(() => physicalDirectory('/data', inventory)).toThrow('mount overlap')
})
