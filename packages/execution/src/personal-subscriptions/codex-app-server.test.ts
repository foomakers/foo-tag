import { expect, it } from 'vitest'
import { runPrivateCodexTurn } from './codex-app-server.js'

const threadId = 'thread-test'
const turnId = 'turn-test'
const environments = [
  { environmentId: 'workspace', cwd: '/workspace', runtimeWorkspaceRoots: ['/workspace'] },
]
const replies = [
  { id: 0, result: {} },
  { id: 1, error: { code: -32600, message: 'unknown environment id `local`' } },
  { id: 2, result: { cwd: 'file:///workspace' } },
  {
    id: 3,
    result: {
      thread: { id: threadId, modelProvider: 'openai_chatgpt_plan', environments, ephemeral: true },
    },
  },
  { id: 4, result: { turn: { id: turnId } } },
  { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } },
]

function fixture(messages: readonly unknown[]) {
  const requests: unknown[] = []
  let closed = false
  const stdio = {
    write: (line: string) => requests.push(JSON.parse(line)),
    lines: (async function* () {
      for (const message of messages) yield JSON.stringify(message)
    })(),
    close: () => {
      closed = true
    },
  }
  return { stdio, requests, closed: () => closed }
}

const options = { model: 'fixture-model', prompt: 'offline only', version: '0.1.0' }

it('binds only the matching ephemeral thread and turn and requires explicit completion', async () => {
  const { stdio, requests, closed } = fixture(replies)
  await expect(runPrivateCodexTurn(stdio, options, new AbortController().signal)).resolves.toBe(
    'completed',
  )
  expect(requests).toEqual([
    {
      id: 0,
      method: 'initialize',
      params: {
        clientInfo: { name: 'FooTag', title: 'FooTag', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      },
    },
    { method: 'initialized', params: {} },
    { id: 1, method: 'environment/info', params: { environmentId: 'local' } },
    { id: 2, method: 'environment/info', params: { environmentId: 'workspace' } },
    {
      id: 3,
      method: 'thread/start',
      params: {
        model: 'fixture-model',
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
        environments: [{ environmentId: 'workspace', cwd: '/workspace' }],
      },
    },
    {
      id: 4,
      method: 'turn/start',
      params: {
        threadId,
        input: [{ type: 'text', text: 'offline only' }],
        sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
      },
    },
  ])
  expect(closed()).toBe(true)
})

it.each([
  [
    'wrong thread',
    [
      ...replies.slice(0, 5),
      {
        method: 'turn/completed',
        params: { threadId: 'other', turn: { id: turnId, status: 'completed' } },
      },
    ],
  ],
  ['unrelated response', [replies[0], { id: 9, result: {} }, ...replies.slice(1)]],
  [
    'local environment enabled',
    [replies[0], { id: 1, result: { cwd: 'file:///local' } }, ...replies.slice(2)],
  ],
  [
    'workspace wrong cwd',
    [...replies.slice(0, 2), { id: 2, result: { cwd: 'file:///elsewhere' } }, ...replies.slice(3)],
  ],
  [
    'wrong provider',
    [
      ...replies.slice(0, 3),
      {
        id: 3,
        result: {
          thread: { id: threadId, modelProvider: 'openai', environments, ephemeral: true },
        },
      },
    ],
  ],
  [
    'local attached',
    [
      ...replies.slice(0, 3),
      {
        id: 3,
        result: {
          thread: {
            id: threadId,
            modelProvider: 'openai_chatgpt_plan',
            environments: [...environments, { environmentId: 'local', cwd: '/tmp' }],
            ephemeral: true,
          },
        },
      },
    ],
  ],
  [
    'persistent thread',
    [
      ...replies.slice(0, 3),
      {
        id: 3,
        result: {
          thread: {
            id: threadId,
            modelProvider: 'openai_chatgpt_plan',
            environments,
            ephemeral: false,
          },
        },
      },
    ],
  ],
  [
    'tool request',
    [...replies.slice(0, 5), { method: 'item/tool/call', id: 31, params: {} }, replies[5]],
  ],
  ['missing result', replies.slice(0, 5)],
  [
    'failed turn',
    [
      ...replies.slice(0, 5),
      {
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'private' } } },
      },
    ],
  ],
] as const)('fails closed on %s without leaking a diagnostic', async (_label, messages) => {
  const { stdio, closed } = fixture(messages)
  await expect(runPrivateCodexTurn(stdio, options, new AbortController().signal)).resolves.toBe(
    'failed',
  )
  expect(closed()).toBe(true)
})

it('publishes only the matching completed assistant message, never an auth or foreign item', async () => {
  const item = (type: string, text: string, thread = threadId) => ({
    method: 'item/completed',
    params: { threadId: thread, turnId, item: { type, text } },
  })
  const { stdio } = fixture([
    ...replies.slice(0, 5),
    item('commandExecution', 'auth diagnostic'),
    item('agentMessage', 'wrong member', 'other-thread'),
    item('agentMessage', 'final ACCESS_TOKEN=synthetic-secret'),
    ...replies.slice(5),
  ])
  const output: string[] = []
  await expect(
    runPrivateCodexTurn(stdio, options, new AbortController().signal, text => output.push(text)),
  ).resolves.toBe('completed')
  expect(output).toEqual(['final ACCESS_TOKEN=[redacted]'])
})
