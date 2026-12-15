import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

// Static server for out/ with Cloudflare Pages-style clean URLs (/a → a.html | a/index.html). No redirects: _redirects is asserted as a file.
const root = fileURLToPath(new URL('../out/', import.meta.url))
const port = Number(process.argv[2] ?? 3123)
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}

const isFile = p => existsSync(p) && statSync(p).isFile()
const resolve = url => {
  const base = join(root, normalize(decodeURIComponent(url.split('?')[0])))
  if (!base.startsWith(root.replace(/\/$/, ''))) return undefined
  return [base, base + '.html', join(base, 'index.html')].find(isFile)
}

createServer((req, res) => {
  const file = resolve(req.url ?? '/')
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found')
    return
  }
  res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' })
  createReadStream(file).pipe(res)
}).listen(port)
