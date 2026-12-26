import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { withTestAssembly } from './__tests__/test-assembly.js'

it('removes a successful owned assembly after the callback returns', () => {
  let path = ''
  const value = withTestAssembly({}, (app, outdir) => {
    path = outdir
    expect(app.outdir).toBe(outdir)
    writeFileSync(join(outdir, 'test-output'), 'owned')
    return 42
  })
  expect(value).toBe(42)
  expect(existsSync(path)).toBe(false)
})

it('cleans only the failing assembly while its peer remains usable', () => {
  withTestAssembly({}, (_, peer) => {
    let failed = ''
    expect(() =>
      withTestAssembly({}, (_, outdir) => {
        failed = outdir
        expect(outdir).not.toBe(peer)
        writeFileSync(join(outdir, 'partial'), 'partial')
        throw new Error('intentional synthesis failure')
      }),
    ).toThrow('intentional synthesis failure')
    expect(existsSync(failed)).toBe(false)
    expect(existsSync(peer)).toBe(true)
  })
})
