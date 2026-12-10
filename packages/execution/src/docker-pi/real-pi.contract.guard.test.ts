import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Guard (r0-3): the opt-in real-pi test needs Docker, so its strength is checked statically,
// on comment-stripped source, by assertion form (not by a bare word).
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const hasEmptySockets = (s: string) => /sockets:\s*\[\s*\]/.test(strip(s))
const assertsOutput = (s: string) =>
  /expect\(\s*kinds\s*\)\.toContain\(\s*['"]output['"]\s*\)/.test(strip(s))
const assertsNotAborted = (s: string) =>
  /expect\([^)]*aborted[^)]*\)\.toBe\(\s*false\s*\)/.test(strip(s))

const src = readFileSync(new URL('./real-pi.contract.test.ts', import.meta.url), 'utf8')

describe('real-pi contract test strength (AC-2 output mapping)', () => {
  it('mounts a model-proxy socket instead of sockets: []', () => {
    expect(hasEmptySockets(src)).toBe(false)
    expect(strip(src)).toMatch(/sockets:\s*\[[^\]]*hostPath/)
  })

  it('asserts an output outcome is collected', () => {
    expect(assertsOutput(src)).toBe(true)
  })

  it('asserts the settled outcome was not aborted', () => {
    expect(assertsNotAborted(src)).toBe(true)
  })

  it('guards reject comment-only / string-only mentions (injected regressions)', () => {
    const weak =
      "// expect(kinds).toContain('output')\n/* expect(x.aborted).toBe(false) */\nconst a = 'output aborted'\nsockets: [] // hostPath"
    expect(assertsOutput(weak)).toBe(false)
    expect(assertsNotAborted(weak)).toBe(false)
    expect(hasEmptySockets(weak)).toBe(true)
    const strong = "expect(kinds).toContain('output')\nexpect(settled.aborted).toBe(false)"
    expect(assertsOutput(strong)).toBe(true)
    expect(assertsNotAborted(strong)).toBe(true)
  })
})
