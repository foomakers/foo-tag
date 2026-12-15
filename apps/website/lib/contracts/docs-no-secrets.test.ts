import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DOCS, TRANSLATIONS, mdxFiles } from './docs-tree'

/** token-like strings and real Slack IDs; fixtures are assembled so this file never holds one */
export const SECRET_PATTERNS: Record<string, RegExp> = {
  slack: /xox[abprs]-[A-Za-z0-9-]{10,}/,
  slackId: /\b[CUW]0[0-9A-Z]{8,10}\b/,
  aws: /AKIA[0-9A-Z]{16}/,
  github: /gh[pousr]_[A-Za-z0-9]{20,}/,
  anthropic: /sk-ant-[A-Za-z0-9-]{10,}/,
  linear: /lin_api_[A-Za-z0-9]{10,}/,
  pem: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
}

export const secretHits = (text: string): string[] =>
  Object.entries(SECRET_PATTERNS).flatMap(([k, re]) => (re.test(text) ? [k] : []))

describe('docs contain no token-like strings or Slack IDs', () => {
  it('detector flags each pattern and passes placeholders', () => {
    const fixtures: Record<string, string> = {
      slack: ['xo', 'xb-', '1234567890-abcdef'].join(''),
      slackId: ['U0', '12ABC3456'].join(''),
      aws: ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join(''),
      github: ['gh', 'p_', 'a'.repeat(24)].join(''),
      anthropic: ['sk-', 'ant-', 'a'.repeat(12)].join(''),
      linear: ['lin_', 'api_', 'a'.repeat(12)].join(''),
      pem: ['-----BEGIN ', 'PRIVATE KEY-----'].join(''),
    }
    for (const [k, v] of Object.entries(fixtures)) expect(secretHits(v), k).toEqual([k])
    expect(secretHits('token: <token>, "<member id>", <channel id>, CONTRIBUTING')).toEqual([])
  })

  it.each(
    [...mdxFiles(), ...mdxFiles(TRANSLATIONS)].map(f => [f.slice(DOCS.length - 4), f] as const),
  )('%s', (_, f) => {
    expect(secretHits(readFileSync(f, 'utf8'))).toEqual([])
  })
})
