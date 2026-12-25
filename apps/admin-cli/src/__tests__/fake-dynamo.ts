import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { onTestFinished } from 'vitest'

/** Refuses the named operations. Forwards everything else when a local DynamoDB is supplied. */
export async function fakeDynamo(
  errors: Record<string, { type: string; message: string }>,
  upstream?: string,
) {
  const calls: string[] = []
  const server = createServer((req, res) => {
    const operation = String(req.headers['x-amz-target']).split('.').at(-1) ?? ''
    calls.push(operation)
    const error = errors[operation]
    if (!error && upstream) {
      const forward = request(upstream, { method: req.method, headers: req.headers }, reply => {
        res.writeHead(reply.statusCode ?? 502, reply.headers)
        reply.pipe(res)
      })
      forward.on('error', () => res.writeHead(502).end())
      req.pipe(forward)
      return
    }
    res.writeHead(error ? 400 : 200, { 'content-type': 'application/x-amz-json-1.0' })
    res.end(
      JSON.stringify(
        error
          ? { __type: `com.amazonaws.dynamodb.v20120810#${error.type}`, message: error.message }
          : { Table: { TableName: 'ops', TableStatus: 'ACTIVE' }, Items: [], Count: 0 },
      ),
    )
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  onTestFinished(() => void server.close())
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls }
}
