import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CORE = ['session', 'collaboration', 'execution']
const ADAPTERS = ['@learnn/slack', '@learnn/telegram']
const IS_TEST = /(\.test\.ts|\/__tests__\/)/

/** Client markup in core source: entity escaping, mentions, links, client URLs (render via shared markers). */
const MARKUP = /&(?:amp|lt|gt);|<[@!#]|<https?:|<\$\{|\|[^|`'"\n]*>`|slack\.com/
/** The model-facing author tag (never posted) is the only mention syntax core may build. */
const MODEL_TAG = ['packages/session/src/pipeline.ts', '`<@${authorId}>: ${text}`']

/** Violations in one source file: adapter import, Slack naming (identifiers; any word outside tests), client markup. */
export function violations(path: string, source: string): string[] {
  const found: string[] = []
  for (const adapter of ADAPTERS)
    if (source.includes(adapter)) found.push(`${path}: imports ${adapter}`)
  const pattern = IS_TEST.test(path)
    ? /\w+Slack\w*|Slack[A-Z]\w*/
    : /\bSlack\b|\w+Slack\w*|Slack\w+/
  const hit = pattern.exec(source)
  if (hit) found.push(`${path}: names ${hit[0]}`)
  const scanned = path === MODEL_TAG[0] ? source.replace(MODEL_TAG[1]!, '') : source
  const markup = IS_TEST.test(path) ? null : MARKUP.exec(scanned)
  if (markup) found.push(`${path}: client markup ${markup[0]}`)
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
    const declared = { ...manifest.dependencies, ...manifest.devDependencies }
    for (const adapter of ADAPTERS) expect(declared).not.toHaveProperty(adapter)
    const found = sources(join(base, 'src')).flatMap(file =>
      violations(relative(ROOT, file), readFileSync(file, 'utf8')),
    )
    expect(found).toEqual([])
  })

  it('catches a planted import and a planted Slack type', () => {
    expect(
      violations('packages/session/src/x.ts', "import { a } from '@learnn/slack'"),
    ).not.toEqual([])
    expect(
      violations('packages/session/src/x.ts', "import { a } from '@learnn/telegram'"),
    ).not.toEqual([])
    expect(violations('packages/session/src/x.ts', 'let p: SlackPublisher')).not.toEqual([])
    expect(violations('packages/session/src/x.test.ts', 'new FakeSlackPublisher()')).not.toEqual([])
    expect(violations('packages/session/src/x.ts', 'const ok: ChannelMessage')).toEqual([])
    for (const planted of [
      "t.replace(/</g, '&lt;')",
      "replaceAll('&', '&amp;')",
      'const m = `<@${id}>`',
      'const l = `<${url}|${title}>`',
      "'<!channel>'",
      'const u = `https://app.slack.com/archives/${c}`',
    ])
      expect(violations('packages/collaboration/src/x.ts', planted)).not.toEqual([])
    expect(violations('packages/session/src/pipeline.ts', "'&lt;'")).not.toEqual([])
    expect(violations('packages/collaboration/src/x.ts', 'untrusted(name)')).toEqual([])
  })
})
