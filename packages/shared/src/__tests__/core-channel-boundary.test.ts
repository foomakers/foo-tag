import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CORE = ['session', 'collaboration', 'execution']
const ADAPTER = '@learnn/slack'
const IS_TEST = /(\.test\.ts|\/__tests__\/)/

/** Violations in one source file: adapter import, or Slack naming (identifiers; any word outside tests). */
export function violations(path: string, source: string): string[] {
  const found: string[] = []
  if (source.includes(ADAPTER)) found.push(`${path}: imports ${ADAPTER}`)
  const pattern = IS_TEST.test(path)
    ? /\w+Slack\w*|Slack[A-Z]\w*/
    : /\bSlack\b|\w+Slack\w*|Slack\w+/
  const hit = pattern.exec(source)
  if (hit) found.push(`${path}: names ${hit[0]}`)
  return found
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (name === 'node_modules' || name === 'dist') return []
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('core is channel-neutral (AC1)', () => {
  it.each(CORE)('%s has no adapter dependency, import or Slack type', pkg => {
    const base = join(ROOT, 'packages', pkg)
    const manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect({ ...manifest.dependencies, ...manifest.devDependencies }).not.toHaveProperty(ADAPTER)
    const found = sources(join(base, 'src')).flatMap(file =>
      violations(relative(ROOT, file), readFileSync(file, 'utf8')),
    )
    expect(found).toEqual([])
  })

  it('catches a planted import and a planted Slack type', () => {
    expect(
      violations('packages/session/src/x.ts', "import { a } from '@learnn/slack'"),
    ).not.toEqual([])
    expect(violations('packages/session/src/x.ts', 'let p: SlackPublisher')).not.toEqual([])
    expect(violations('packages/session/src/x.test.ts', 'new FakeSlackPublisher()')).not.toEqual([])
    expect(violations('packages/session/src/x.ts', 'const ok: ChannelMessage')).toEqual([])
  })
})
