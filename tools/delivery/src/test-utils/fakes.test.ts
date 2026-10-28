import { describe, expect, it } from 'vitest'
import { commandKey, fakeProbes, fakeRunner, indexOfCall, recordingLogger } from './fakes.js'

describe('fakes self-test', () => {
  it('returns scripted responses and records calls in order', () => {
    const { run, calls } = fakeRunner({ 'git status --porcelain': { stdout: ' M a' } })
    expect(run('git', ['status', '--porcelain']).stdout).toBe(' M a')
    expect(run('git', ['other']).code).toBe(0)
    expect(calls.map(c => c.key)).toEqual(['git status --porcelain', 'git other'])
  })

  it('matches by longest prefix before falling back', () => {
    const { run } = fakeRunner({ 'git log': { stdout: 'subjects' } })
    expect(run('git', ['log', '--format=%s', 'a..b']).stdout).toBe('subjects')
  })

  it('records logger messages separately', () => {
    const log = recordingLogger()
    log.info('hi')
    log.error('boom')
    expect(log.infos).toEqual(['hi'])
    expect(log.errors).toEqual(['boom'])
  })

  it('builds probes with overrides and a sensible default', () => {
    expect(fakeProbes().dockerRunning()).toBe(true)
    expect(fakeProbes({ dockerRunning: () => false }).dockerRunning()).toBe(false)
  })

  it('indexes calls and formats command keys', () => {
    const { run, calls } = fakeRunner({})
    run('svc', ['start'])
    expect(indexOfCall(calls, 'svc start')).toBe(0)
    expect(commandKey({ cmd: 'svc', args: ['start'] })).toBe('svc start')
  })
})
