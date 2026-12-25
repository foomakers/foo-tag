import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { onTestFinished } from 'vitest'

/** DynamoDB endpoint that refuses the operations named in `errors` and accepts every other one. */
export async function fakeDynamo(errors: Record<string, { type: string; message: string }>) {
  const calls: string[] = []
  const server = createServer((req, res) => {
    const operation = String(req.headers['x-amz-target']).split('.').at(-1) ?? ''
    calls.push(operation)
    const error = errors[operation]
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
