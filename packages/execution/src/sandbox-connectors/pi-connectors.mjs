// pi extension, loaded inside the container: the channel's Connectors as pi tools.
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { text } from 'node:stream/consumers'

/** One JSON-RPC call on the job's Connector socket. */
async function rpc({ socketPath, token }, method, params, signal) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const response = await new Promise((resolve, reject) => {
    request({ socketPath, path: '/', method: 'POST', headers, signal }, resolve)
      .on('error', reject)
      .end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
  })
  if (response.statusCode !== 200) throw new Error('connector request refused')
  const { result, error } = JSON.parse(await text(response))
  if (error) throw new Error(error.message)
  return result
}

export default async function connectorTools(pi) {
  // Written by the launcher next to this file: the token stays out of pi's environment.
  const job = JSON.parse(await readFile(new URL('./connectors.json', import.meta.url), 'utf8'))
  const { tools } = await rpc(job, 'list')
  for (const { name, description, inputSchema } of tools)
    pi.registerTool({
      name,
      label: name,
      description: description || name,
      parameters: inputSchema,
      execute: async (_id, input, signal) => {
        const { ok, content } = await rpc(job, 'call', { name, input }, signal)
        // A throw is how pi marks a tool result as an error.
        if (!ok) throw new Error(content)
        return { content: [{ type: 'text', text: content }], details: undefined }
      },
    })
}
