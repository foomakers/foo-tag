import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redirects } from '../redirects.mjs'

/** Next-style path pattern → Cloudflare Pages: a trailing `:name*` becomes `/*` and `:splat`. */
const toSource = p => p.replace(/\/:[A-Za-z_]+\*$/, '/*')
const toDestination = p => p.replace(/:[A-Za-z_]+\*/, ':splat')

/** `redirects.mjs` entries → Cloudflare Pages `_redirects` content (one `source destination status` per line). */
export const renderRedirects = list =>
  list
    .map(r => `${toSource(r.source)} ${toDestination(r.destination)} ${r.permanent ? 301 : 302}`)
    .join('\n') + '\n'

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'out')

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, '_redirects'), renderRedirects(redirects))
}
