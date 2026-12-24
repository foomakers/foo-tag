import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { ProxyAuditStore } from '@learnn/storage-sqlite'
import { assert, expect, it } from 'vitest'
import { createModelProxy } from './run.js'
import { modelCommand } from './command.js'

const fakePi = `#!${process.execPath}
const fs=require('node:fs')
const config=JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR+'/models.json'))
const provider=config.providers.anthropic
const model=process.argv[process.argv.indexOf('--model')+1]
fetch(provider.baseUrl+'/v1/messages?beta=true',{method:'POST',headers:{'x-api-key':provider.apiKey},body:JSON.stringify({model,max_tokens:10,stream:true,messages:[{role:'user',content:'sandbox prompt'}]})})
  .then(async res=>console.log(JSON.stringify({status:res.status,text:await res.text(),args:process.argv,env:process.env})))
  .catch(()=>process.exitCode=1)
`

it('runs the configured RPC executable through the socket and fails closed on socket loss', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mp-'))
  const home = join(root, 'home'),
    bin = join(root, 'bin')
  const db = new Database(':memory:')
  const serviceKey = 'service-fixture-only'
  const requests: Request[] = []
  const proxy = createModelProxy({
    audit: new ProxyAuditStore(db),
    socketRoot: root,
    model: 'claude',
    provider: 'anthropic',
    apiKey: serviceKey,
    ttlMs: 30000,
    budget: { requiresInputBound: () => false, check: () => ({ allowed: true }), record: () => 0 },
    transport: async (input, init) => {
      const request = new Request(input, init)
      if (new URL(request.url).pathname === '/v1/messages/count_tokens')
        return Response.json({ input_tokens: 1 })
      requests.push(request)
      return new Response('data: delta\n\n', { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const lease = await proxy.open()
  try {
    await Promise.all([mkdir(home), mkdir(bin)])
    const args = modelCommand(
      { ...lease, socket: { ...lease.socket, containerPath: lease.socket.hostPath } },
      [],
    ).slice(1)
    const launch = () =>
      promisify(execFile)(process.execPath, args, { env: { HOME: home, PATH: bin }, timeout: 5000 })
    lease.activate('job')
    // An empty PATH directory cannot resolve an installed pi or gh.
    await expect(launch()).rejects.toMatchObject({ code: 1 })
    await writeFile(join(bin, 'pi'), fakePi, { mode: 0o700 })
    const first = JSON.parse((await launch()).stdout)
    expect(first).toMatchObject({ status: 200, text: 'data: delta\n\n' })
    expect(first.args).toEqual(expect.arrayContaining(['--mode', 'rpc', '--model', 'claude']))
    expect(JSON.stringify({ first, args })).not.toContain(serviceKey)
    for (const dir of await readdir(home)) {
      expect(await readFile(join(home, dir, 'models.json'), 'utf8')).not.toContain(serviceKey)
    }
    const [request] = requests
    assert.isDefined(request)
    expect(request.headers.get('authorization')).toBe('Bearer ' + serviceKey)
    const rows = db.prepare('SELECT * FROM model_proxy_audit').all()
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toMatch(/sandbox prompt|data: delta|service-fixture-only/)
    await lease.close()
    expect(JSON.parse((await launch()).stdout).status).toBe(502)
    expect(requests).toHaveLength(1)
  } finally {
    await lease.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})
