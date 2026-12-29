import { request } from 'node:http'

/** One JSON-RPC request on a job's Connector socket, as the sandbox sends it. */
export function rpc(
  socketPath: string,
  token: string,
  message: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const req = request({ socketPath, path: '/', method: 'POST', headers }, res => {
      let body = ''
      res
        .on('data', chunk => (body += chunk))
        .on('error', reject)
        .on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject).end(typeof message === 'string' ? message : JSON.stringify(message))
  })
}

export const message = (method: string, params?: unknown) => ({
  ...{ jsonrpc: '2.0', id: 1, method },
  ...(params !== undefined && { params }),
})
