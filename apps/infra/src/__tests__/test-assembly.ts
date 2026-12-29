import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { App, type AppProps } from 'aws-cdk-lib'

/** Test-only assembly; consume all on-disk artifacts before returning. */
export function withTestAssembly<T>(
  props: Omit<AppProps, 'outdir'>,
  run: (app: App, outdir: string) => T,
): T {
  const outdir = mkdtempSync(join(tmpdir(), 'foo-tag-bundle-'))
  try {
    return run(new App({ ...props, outdir }), outdir)
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
}
