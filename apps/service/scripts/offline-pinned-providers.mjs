// Disposable fixture. A private Unix proxy maps only the expected provider origin to loopback TLS.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, chmod, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { connect } from 'node:net'
import { join } from 'node:path'
import { listenEgressSocket } from '../../../packages/execution/dist/egress-proxy/server.js'

const claudeToken = 'synthetic-claude-member-grant'
const claudeModel = 'claude-sonnet-4-6'
export const codexModel = 'gpt-5.4'
const tool = 'mcp__footag_broker__workspace_exec'

export function pinnedClaude(root) {
  return {
    binary: '/usr/local/bin/claude',
    model: claudeModel,
    approvalReference: 'offline-synthetic-only',
    // Replace external login with the state a first-party account would leave in this exact home.
    // The stock binary still performs auth status, tool negotiation, inference and logout.
    terminal: async binding => ({
      ...binding,
      binary: '/usr/local/bin/claude',
      login: async signal => {
        assert.equal(binding.owner.userId, 'alice')
        if (signal.aborted) return false
        await writeFile(
          join(binding.home, '.credentials.json'),
          JSON.stringify({
            claudeAiOauth: {
              accessToken: claudeToken,
              refreshToken: 'synthetic-claude-renewal',
              expiresAt: Date.now() + 600_000,
              scopes: ['user:inference', 'user:profile'],
              subscriptionType: 'max',
              rateLimitTier: 'default_claude_max_5x',
            },
          }),
          { mode: 0o600, flag: 'wx' },
        )
        await writeFile(
          join(binding.home, 'settings.json'),
          JSON.stringify({ env: { NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt' } }),
          { mode: 0o600 },
        )
        await writeFile(join(root, 'last-claude-home'), binding.home, { mode: 0o600 })
        return !signal.aborted
      },
    }),
  }
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
}

function workspaceCommand(root, home, kind) {
  const guard = [
    'test "$PWD" = /workspace',
    'test "$(ls /sys/class/net)" = lo',
    'test ! -e /var/run/docker.sock',
    'test ! -e /run/foo-tag-personal',
    'test -z "${ACCESS_TOKEN:-}${ANTHROPIC_API_KEY:-}${AWS_ACCESS_KEY_ID:-}${SLACK_BOT_TOKEN:-}"',
    'test ! -e "$1"',
    'test ! -e "$2"',
  ].join(' && ')
  const work = {
    write: 'printf alice-wrote > shared.txt; cat shared.txt',
    read: 'printf bob-wrote > codex-proof.txt; cat shared.txt',
    pending: 'printf started > pending.txt; sleep 120',
  }[kind]
  // Fixture and run paths are passed as arguments, never interpolated into the shell script.
  return ['/bin/sh', '-ec', guard + ' && { ' + work + '; }', 'probe', root, home]
}

function claudeBlock(lastMessage, root, home) {
  const result = lastMessage.find(item => item.type === 'tool_result')
  if (result) {
    const interrupted = result.tool_use_id === 'toolu_offline_pending'
    if (!interrupted) {
      assert.equal(result.is_error ?? false, false)
      assert.match(JSON.stringify(result.content), /alice-wrote/)
    }
    return {
      content: { type: 'text', text: '' },
      delta: {
        type: 'text_delta',
        text: interrupted ? 'Synthetic interrupted turn' : 'Alice wrote the shared file.',
      },
      stopReason: 'end_turn',
    }
  }
  const pending = lastMessage.some(item => item.text?.trimEnd().endsWith('PENDING-A'))
  return {
    content: {
      type: 'tool_use',
      id: pending ? 'toolu_offline_pending' : 'toolu_offline',
      name: tool,
      input: {},
    },
    delta: {
      type: 'input_json_delta',
      partial_json: JSON.stringify({
        argv: workspaceCommand(root, home, pending ? 'pending' : 'write'),
      }),
    },
    stopReason: 'tool_use',
  }
}

function claudeEvents(body, root, home) {
  assert.deepEqual(
    body.tools.map(item => item.name),
    [tool],
  )
  const lastMessage = body.messages.at(-1).content
  assert.ok(Array.isArray(lastMessage))
  const { content, delta, stopReason } = claudeBlock(lastMessage, root, home)
  const usage = { input_tokens: 10, output_tokens: 5 }
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_offline',
        type: 'message',
        role: 'assistant',
        content: [],
        model: claudeModel,
        usage,
      },
    },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage,
    },
    { type: 'message_stop' },
  ]
}

function codexEvents(body, root, home, previousHome) {
  assert.ok(body.tools.some(item => item.name === 'exec_command'))
  const toolOutput = body.input.find(item => item.type === 'function_call_output')
  const command = workspaceCommand(root, home, 'read')
  command[2] = command[2].replace('test ! -e "$2"', 'test ! -e "$2" && test ! -e "$3"')
  command.push(previousHome)
  if (toolOutput) assert.match(JSON.stringify(toolOutput.output), /alice-wrote/)
  const item = toolOutput
    ? {
        id: 'msg_offline',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Bob read Alice’s shared file.', annotations: [] }],
      }
    : {
        id: 'fc_offline',
        type: 'function_call',
        call_id: 'call_offline',
        status: 'completed',
        name: 'exec_command',
        arguments: JSON.stringify({
          cmd: command.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' '),
          workdir: '/workspace',
        }),
      }
  const response = {
    id: toolOutput ? 'resp_answer' : 'resp_tool',
    status: 'completed',
    output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  }
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]
}

async function serveModel(req, res, { provider, root, home, token }) {
  const url = new URL(req.url, 'https://' + req.headers.host)
  const isClaude = provider === 'claude-code'
  if (req.method !== 'POST' || url.pathname !== (isClaude ? '/v1/messages' : '/v1/responses')) {
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
    return
  }
  assert.equal(url.hostname, isClaude ? 'api.anthropic.com' : 'api.openai.com')
  assert.equal(req.headers.authorization, 'Bearer ' + (isClaude ? claudeToken : token()))
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks))
  assert.equal(body.model, isClaude ? claudeModel : codexModel)
  assert.equal(body.stream, true)
  const events = isClaude
    ? claudeEvents(body, root, home)
    : codexEvents(body, root, home, await readFile(join(root, 'last-claude-home'), 'utf8'))
  sse(res, events)
}

async function recordClaudeLogout(root, home) {
  const seeded = await readFile(join(root, 'last-claude-home'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (seeded !== home) return
  const contents = await readFile(join(home, '.credentials.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  assert.ok(
    !contents || !JSON.parse(contents).claudeAiOauth,
    'Native Claude logout retained the grant',
  )
  await appendFile(join(root, 'claude-logouts'), 'logout\n', { mode: 0o600 })
}

async function startModelServer(fixture) {
  const server = createServer(
    {
      key: await readFile(join(fixture.root, 'fixture.key')),
      cert: await readFile(join(fixture.root, 'fixture.crt')),
    },
    (req, res) => {
      void serveModel(req, res, fixture).catch(error => {
        console.error(
          'Offline model fixture refused:',
          error.stack?.split('\n').find(line => line.startsWith('    at ')),
        )
        res.writeHead(400, { 'content-type': 'application/json' }).end('{}')
      })
    },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

export function pinnedProviderEgress(root, token) {
  return async (owner, home, signal) => {
    assert.equal(process.platform, 'linux')
    assert.equal(signal.aborted, false)
    const host = owner.provider === 'claude-code' ? 'api.anthropic.com' : 'api.openai.com'
    const server = await startModelServer({ provider: owner.provider, root, home, token })
    const socket = join(home, 'provider-egress.sock')
    const port = server.address().port
    const stopModel = () =>
      new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
    let close
    try {
      close = await listenEgressSocket(socket, {
        admit: async target =>
          target.host === host && target.port === 443 ? '127.0.0.1' : undefined,
        dial: () => connect(port, '127.0.0.1'),
      })
      await chmod(socket, 0o600)
    } catch (error) {
      await Promise.allSettled([close?.(), stopModel()])
      throw error
    }
    return async () => {
      try {
        await close()
      } finally {
        await stopModel()
      }
      if (owner.provider === 'claude-code') await recordClaudeLogout(root, home)
    }
  }
}
