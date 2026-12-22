import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..')
const CORE = [
  'session',
  'collaboration',
  'execution',
  'integrity',
  'connectors',
  'slack',
  'telegram',
  'shared',
]
const DRIVER = 'better-sqlite3'
const ADAPTER = '@learnn/storage-sqlite'
/** Tests and test support (`test-utils`, consumed only by tests) may open the SQLite adapter. */
const IS_TEST = /(\.test\.ts|\/__tests__\/|\/test-utils\/)/
const IMPORT =
  /from\s+['"](better-sqlite3|@learnn\/storage-sqlite|@learnn\/storage-dynamodb|@aws-sdk\/[^'"]+)(?:\/[^'"]*)?['"]|import\(\s*['"](better-sqlite3|@learnn\/storage-sqlite|@learnn\/storage-dynamodb|@aws-sdk\/[^'"]+)/

/** Violation in one source file: a driver or adapter import outside tests (ADR-009). */
export function storageViolation(path: string, source: string): string | null {
  if (IS_TEST.test(path)) return null
  const hit = IMPORT.exec(source)
  return hit ? `${path}: imports ${hit[1] ?? hit[2]}` : null
}

type Manifest = { dependencies?: Record<string, string> }

function manifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')) as Manifest
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (name === 'node_modules' || name === 'dist') return []
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('core is storage-neutral (ADR-009, AC-1)', () => {
  it.each(CORE)('%s has no driver or adapter dependency or production import', pkg => {
    const deps = manifest(join('packages', pkg)).dependencies ?? {}
    expect(deps).not.toHaveProperty(DRIVER)
    expect(deps).not.toHaveProperty(ADAPTER)
    const found = sources(join(ROOT, 'packages', pkg, 'src')).flatMap(file => {
      const v = storageViolation(relative(ROOT, file), readFileSync(file, 'utf8'))
      return v ? [v] : []
    })
    expect(found).toEqual([])
  })

  it('only storage-sqlite depends on the driver', () => {
    const owners = ['packages', 'apps'].flatMap(group =>
      readdirSync(join(ROOT, group))
        .filter(name => DRIVER in (manifest(join(group, name)).dependencies ?? {}))
        .map(name => `${group}/${name}`),
    )
    expect(owners).toEqual(['packages/storage-sqlite'])
  })

  it('only storage-dynamodb and the service Lambda handlers depend on the AWS SDK (ADR-011)', () => {
    const owners = ['packages', 'apps'].flatMap(group =>
      readdirSync(join(ROOT, group))
        .filter(name =>
          Object.keys(manifest(join(group, name)).dependencies ?? {}).some(d =>
            d.startsWith('@aws-sdk/'),
          ),
        )
        .map(name => `${group}/${name}`),
    )
    expect(owners).toEqual(['packages/storage-dynamodb', 'apps/service'])
  })

  it('apps/service imports the AWS SDK only under src/lambda', () => {
    const found = sources(join(ROOT, 'apps/service/src')).filter(
      file =>
        !IS_TEST.test(file) &&
        !relative(join(ROOT, 'apps/service/src'), file).startsWith('lambda/') &&
        /['"]@aws-sdk\//.test(readFileSync(file, 'utf8')),
    )
    expect(found.map(f => relative(ROOT, f))).toEqual([])
  })

  it('catches a planted AWS SDK import', () => {
    expect(
      storageViolation(
        'packages/session/src/x.ts',
        "import { DynamoDBClient } from '@aws-sdk/client-dynamodb'",
      ),
    ).not.toBeNull()
    expect(
      storageViolation('packages/slack/src/x.ts', "import('@aws-sdk/lib-dynamodb')"),
    ).not.toBeNull()
  })

  it('catches a planted import', () => {
    expect(
      storageViolation('packages/session/src/x.ts', "import Database from 'better-sqlite3'"),
    ).not.toBeNull()
    expect(
      storageViolation(
        'packages/slack/src/x.ts',
        "import { openDb } from '@learnn/storage-sqlite'",
      ),
    ).not.toBeNull()
    expect(
      storageViolation('packages/session/src/x.ts', "await import('better-sqlite3')"),
    ).not.toBeNull()
    expect(
      storageViolation(
        'packages/session/src/x.test.ts',
        "import { openTestDb } from '@learnn/storage-sqlite'",
      ),
    ).toBeNull()
    expect(
      storageViolation(
        'packages/session/src/test-utils/x.ts',
        "import { openTestDb } from '@learnn/storage-sqlite'",
      ),
    ).toBeNull()
    expect(
      storageViolation(
        'packages/session/src/x.ts',
        "import type { SessionStore } from '@learnn/shared'",
      ),
    ).toBeNull()
  })
})
