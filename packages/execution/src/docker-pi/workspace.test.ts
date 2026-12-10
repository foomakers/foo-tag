import { describe, it, expect } from 'vitest'
import type { GitRunner } from '../repository-workspace/git-runner.js'
import { gitWorkspace } from './workspace.js'

describe('gitWorkspace', () => {
  it('clones into a distinct dir per job and pins the recorded commit via GitLocalCopy', async () => {
    const calls: string[][] = []
    const git: GitRunner = async args => {
      calls.push(args)
      return { exitCode: 0, stdout: 'abc\n', stderr: '' }
    }
    const prepare = gitWorkspace({
      root: '/data',
      cloneUrl: r => `https://x/${r}.git`,
      branch: 'main',
      git,
    })
    const a = await prepare('o/r', 'c0ffee')
    const b = await prepare('o/r', 'c0ffee')
    expect(a).not.toBe(b)
    expect(a.startsWith('/data/')).toBe(true)
    expect(calls[0]).toEqual(expect.arrayContaining(['clone', 'https://x/o/r.git', a]))
    expect(calls.some(c => c.join(' ') === 'checkout --detach c0ffee')).toBe(true)
  })
})
