import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { piHost, runPi } from '../model-proxy/__tests__/real-pi.js'
import { anthropicTurn } from '../test-utils/index.js'

// What the launcher relies on in the pinned pi. Rerun on every pi version bump.
const extension = `
export default async function (pi) {
  const tools = await Promise.resolve([{ name: 'crm__get', fails: false }, { name: 'crm__create', fails: true }])
  for (const { name, fails } of tools)
    pi.registerTool({
      name, label: name, description: 'From the service',
      parameters: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      execute: async (_id, input) => {
        if (fails) throw new Error('refused ' + input.id)
        return { content: [{ type: 'text', text: 'answer for ' + input.id }], details: undefined }
      },
    })
}
`

interface Sent {
  tools: { name: string; input_schema: unknown }[]
  messages: { content: string | { type: string; is_error?: boolean }[] }[]
}

it('pi 1.4.0 registers tools of an async extension from plain JSON Schemas', async () => {
  const { root, home, env } = await piHost()
  const sent: Sent[] = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    sent.push(JSON.parse(body))
    const call = ['crm__get', 'crm__create'][sent.length - 1]
    const turn = call ? { tool: call, input: { id: 'acme' } } : { text: 'all done' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(await anthropicTurn('claude-opus-5-6', turn).text())
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  onTestFinished(() => void provider.close())
  const baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
  await writeFile(
    join(home, 'models.json'),
    JSON.stringify({ providers: { anthropic: { baseUrl, apiKey: 'fixture' } } }),
  )
  const file = join(root, 'connectors.js')
  await writeFile(file, extension)

  const flags = ['--mode', 'rpc', '--no-session', '--no-skills', '--extension', file]
  const model = ['--provider', 'anthropic', '--model', 'claude-opus-5-6']
  const pi = join(root, 'bin', 'pi')
  const launch = `require('node:child_process').spawn(process.argv[1], process.argv.slice(2), { stdio: 'inherit' })`
  const args = ['-e', launch, '--', pi, ...model, ...flags]
  const out = await runPi(args, { ...env, PI_CODING_AGENT_DIR: home }, home)

  expect(out).toContain('all done')
  const tool = sent[0]?.tools.find(t => t.name === 'crm__get')
  expect(tool?.input_schema).toMatchObject({ required: ['id'], type: 'object' })
  const results = sent.slice(1).map(r => r.messages.at(-1)!.content)
  expect(JSON.stringify(results[0])).toContain('answer for acme')
  expect(results[1]).toEqual([expect.objectContaining({ type: 'tool_result', is_error: true })])
  expect(JSON.stringify(results[1])).toContain('refused acme')
}, 60_000)
