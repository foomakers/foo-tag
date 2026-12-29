import { describe, it, expect } from 'vitest'
import { checkOutFiles, containsSecret } from './out-checks.js'
import type { OutCheckConfig, OutFile } from './out.types.js'

const config: OutCheckConfig = { allowedExtensions: ['txt', 'md', 'json'], maxBytes: 64 }

const clean: OutFile = { name: 'report.md', content: 'all good' }
const disallowed: OutFile = { name: 'payload.exe', content: 'x' }
const oversize: OutFile = { name: 'big.txt', content: 'a'.repeat(65) }
const secret: OutFile = {
  name: 'env.txt',
  content: 'AWS_KEY=AKIAIOSFODNN7EXAMPLE and api_key="supersecretvalue"',
}

describe('containsSecret', () => {
  it('detects an AWS key, a private key and a slack token', () => {
    expect(containsSecret('id AKIAIOSFODNN7EXAMPLE')).toBe(true)
    expect(containsSecret('-----BEGIN PRIVATE KEY-----')).toBe(true)
    expect(containsSecret('token xoxb-123456789012-abcdefabcdef')).toBe(true)
  })

  it('passes clean content', () => {
    expect(containsSecret('nothing to hide here')).toBe(false)
  })

  // Built at runtime: no literal here may look like a key to the CI secret scan.
  it.each(['ant-api03', 'proj', 'or-v1'])('detects a hyphenated sk-%s key', kind => {
    expect(containsSecret(`key ${['sk', kind, 'a1B2'.repeat(8)].join('-')}`)).toBe(true)
  })

  it.each(['sk-button-primary-large-container', 'task-runner'])('passes %s', text => {
    expect(containsSecret(text)).toBe(false)
  })
})

describe('checkOutFiles', () => {
  it('passes clean files within format and size', () => {
    const result = checkOutFiles([clean], config)
    expect(result.passed).toEqual([clean])
    expect(result.skipped).toEqual([])
  })

  it('skips a disallowed format with reason', () => {
    const result = checkOutFiles([disallowed], config)
    expect(result.passed).toEqual([])
    expect(result.skipped).toEqual([{ name: 'payload.exe', reason: 'disallowed-format' }])
  })

  it('skips an oversize file with reason', () => {
    const result = checkOutFiles([oversize], config)
    expect(result.skipped).toEqual([{ name: 'big.txt', reason: 'oversize' }])
  })

  it('withholds a secret-bearing file, never returns it as passing (AC-2)', () => {
    const result = checkOutFiles([secret], config)
    expect(result.passed).toEqual([])
    expect(result.skipped).toEqual([{ name: 'env.txt', reason: 'secret-detected' }])
  })

  it('attaches the clean files and skips the rest (boundary)', () => {
    const result = checkOutFiles([clean, disallowed, oversize, secret], config)
    expect(result.passed).toEqual([clean])
    expect(result.skipped.map(s => s.reason)).toEqual([
      'disallowed-format',
      'oversize',
      'secret-detected',
    ])
  })
})
