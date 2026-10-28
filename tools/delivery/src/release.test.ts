import { describe, expect, it } from 'vitest'
import { createRelease, type ReleaseOptions } from './release.js'
import { fakeRunner, indexOfCall, recordingLogger } from './test-utils/fakes.js'

interface GitState {
  branch?: string
  status?: string
  tagsAtHead?: string
  tagList?: string
  subjects?: string
}

function gitResponses(s: GitState): Record<string, { stdout: string }> {
  return {
    'git rev-parse --abbrev-ref HEAD': { stdout: s.branch ?? 'main' },
    'git status --porcelain': { stdout: s.status ?? '' },
    'git tag --points-at HEAD': { stdout: s.tagsAtHead ?? '' },
    'git tag --list': { stdout: s.tagList ?? '' },
    'git log --format=%s': { stdout: s.subjects ?? '' },
  }
}

const opts: ReleaseOptions = { bump: 'patch', seedVersion: '0.1.0', publishGithubRelease: false }

describe('createRelease', () => {
  it('cuts an annotated tag with generated notes on a clean main', () => {
    const { run, calls } = fakeRunner(gitResponses({ tagList: 'v0.1.0', subjects: 'feat: thing' }))
    const log = recordingLogger()
    const out = createRelease({ run, log }, opts)
    expect(out.status).toBe('released')
    expect(out.tag).toBe('v0.1.1')
    const tagCall = calls.find(c => c.key.startsWith('git tag -a v0.1.1'))
    expect(tagCall).toBeDefined()
    expect(tagCall!.args).toContain('-m')
  })

  it('refuses off main without tagging', () => {
    const { run, calls } = fakeRunner(gitResponses({ branch: 'feature/x' }))
    const out = createRelease({ run, log: recordingLogger() }, opts)
    expect(out.status).toBe('refused')
    expect(indexOfCall(calls, 'git tag -a')).toBe(-1)
  })

  it('refuses a dirty tree without tagging', () => {
    const { run, calls } = fakeRunner(gitResponses({ status: ' M file.ts' }))
    const out = createRelease({ run, log: recordingLogger() }, opts)
    expect(out.status).toBe('refused')
    expect(indexOfCall(calls, 'git tag -a')).toBe(-1)
  })

  it('is idempotent when HEAD already carries the latest tag', () => {
    const { run, calls } = fakeRunner(gitResponses({ tagList: 'v0.1.0', tagsAtHead: 'v0.1.0' }))
    const out = createRelease({ run, log: recordingLogger() }, opts)
    expect(out.status).toBe('exists')
    expect(out.tag).toBe('v0.1.0')
    expect(indexOfCall(calls, 'git tag -a')).toBe(-1)
  })

  it('publishes a GitHub release when asked', () => {
    const { run, calls } = fakeRunner(gitResponses({ tagList: 'v0.1.0' }))
    const out = createRelease(
      { run, log: recordingLogger() },
      { ...opts, publishGithubRelease: true },
    )
    expect(out.status).toBe('released')
    expect(indexOfCall(calls, 'gh release create v0.1.1')).toBeGreaterThan(-1)
  })
})
