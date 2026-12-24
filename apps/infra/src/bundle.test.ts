import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { App } from 'aws-cdk-lib'
import { describe, expect, it } from 'vitest'
import { ServerlessStack } from './serverless-stack.js'

/** Real esbuild bundling of every handler, read back from the cloud assembly. */
function bundles() {
  const outdir = mkdtempSync(join(tmpdir(), 'foo-tag-bundle-'))
  const app = new App({ outdir, context: { 'aws:cdk:enable-asset-metadata': true } })
  new ServerlessStack(app, 'Bundle')
  const assembly = app.synth()
  const resources = assembly.getStackByName('Bundle').template.Resources as Record<
    string,
    { Type: string; Metadata?: Record<string, string> }
  >
  const read = (logicalPrefix: string) => {
    const [, resource] =
      Object.entries(resources).find(
        ([id, r]) => r.Type === 'AWS::Lambda::Function' && id.startsWith(logicalPrefix),
      ) ?? []
    const dir = join(outdir, resource?.Metadata?.['aws:asset:path'] ?? 'missing')
    const file = readdirSync(dir).find(f => /^index\.m?js$/.test(f))
    return readFileSync(join(dir, file ?? 'missing'), 'utf8')
  }
  return { ingress: read('Ingress'), worker: read('Worker'), console: read('ConsoleApi') }
}

describe('Lambda bundles (ADR-009)', () => {
  const { ingress, worker, console } = bundles()

  it('contain no better-sqlite3 or SQLite adapter', () => {
    for (const code of [ingress, worker, console]) {
      expect(code.length).toBeGreaterThan(1000)
      expect(code).not.toContain('better-sqlite3')
      expect(code).not.toContain('better_sqlite3')
    }
  })

  it('keep the core out of the ingress and the console API', () => {
    // A literal only the composition root carries (names are minified): the ingress stays small.
    expect(ingress).not.toContain('Bound checkout unavailable')
    expect(console).not.toContain('Bound checkout unavailable')
    expect(worker).toContain('Bound checkout unavailable')
  })
}, 180_000)
