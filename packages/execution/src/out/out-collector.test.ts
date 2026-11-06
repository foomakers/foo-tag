import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectOutFiles } from './out-collector.js'

const made: string[] = []

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'out-'))
  made.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('collectOutFiles', () => {
  it('collects regular files sorted by name, ignoring sub-directories', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'b.txt'), 'second')
    await writeFile(join(dir, 'a.txt'), 'first')
    await mkdir(join(dir, 'nested'))
    const files = await collectOutFiles(dir)
    expect(files).toEqual([
      { name: 'a.txt', content: 'first' },
      { name: 'b.txt', content: 'second' },
    ])
  })

  it('returns an empty set for a missing directory (empty /out)', async () => {
    const files = await collectOutFiles(join(tmpdir(), 'does-not-exist-out-30'))
    expect(files).toEqual([])
  })
})
