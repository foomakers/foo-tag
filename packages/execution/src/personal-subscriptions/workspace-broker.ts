import type { RpcStdio } from '../docker-pi/docker-lifecycle.js'

export interface PersonalRunOwner {
  readonly teamId: string
  readonly userId: string
  readonly accountId: string
  readonly channelId: string
  readonly provider: 'claude-code' | 'codex'
  readonly runId: string
}

interface WorkspaceResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const maximumOutput = 64 * 1024
const maximumLine = 1024 * 1024
const tool = 'workspace_exec'

function ownerKey(owner: PersonalRunOwner) {
  return JSON.stringify([
    owner.teamId,
    owner.userId,
    owner.accountId,
    owner.channelId,
    owner.provider,
    owner.runId,
  ])
}

export function samePersonalRun(left: PersonalRunOwner, right: PersonalRunOwner) {
  return ownerKey(left) === ownerKey(right)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function validArgument(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0')
}

function commandArgs(value: unknown): string[] | undefined {
  const args = record(value)
  if (!args || Object.keys(args).length !== 1) return undefined
  const argv = args['argv']
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.length > 128 ||
    !argv.every(validArgument) ||
    !argv[0]
  )
    return undefined
  return [...argv]
}

function workspaceResult(value: unknown, id: number): WorkspaceResult | undefined {
  const result = record(value)
  if (!result || result['id'] !== id) return undefined
  const { exitCode, stdout, stderr } = result
  if (
    typeof exitCode !== 'number' ||
    !Number.isInteger(exitCode) ||
    typeof stdout !== 'string' ||
    typeof stderr !== 'string'
  )
    return undefined
  if (stdout.length + stderr.length > maximumOutput) return undefined
  return { exitCode, stdout, stderr }
}

/** A bounded command protocol to one already-verified, workspace-only container. */
export class PersonalWorkspaceBroker {
  private readonly owner: string
  private readonly lines: AsyncIterator<string>
  private nextId = 0
  private pending = false
  private closed = false

  constructor(
    owner: PersonalRunOwner,
    private readonly workspace: RpcStdio,
    private readonly signal: AbortSignal,
  ) {
    this.owner = ownerKey(owner)
    this.lines = workspace.lines[Symbol.asyncIterator]()
  }

  async execute(owner: PersonalRunOwner, input: unknown): Promise<WorkspaceResult | undefined> {
    const argv = commandArgs(input)
    if (!argv || !this.canExecute(owner)) return undefined
    this.pending = true
    try {
      const id = ++this.nextId
      this.workspace.write(JSON.stringify({ id, argv }))
      const line = await this.lines.next()
      if (line.done || this.signal.aborted || line.value.length > maximumLine)
        return this.invalidate()
      const result = workspaceResult(JSON.parse(line.value), id)
      return result ?? this.invalidate()
    } catch {
      return this.invalidate()
    } finally {
      this.pending = false
    }
  }

  private canExecute(owner: PersonalRunOwner) {
    return !this.closed && !this.pending && !this.signal.aborted && ownerKey(owner) === this.owner
  }

  get integrityConfirmed(): boolean {
    return !this.closed
  }

  private invalidate(): undefined {
    this.closed = true
    return undefined
  }
}

const workerSource = String.raw`
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const limit = 65536;
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
function output(id, exitCode, stdout, stderr) {
  process.stdout.write(JSON.stringify({ id, exitCode, stdout, stderr }) + '\n');
}
function valid(argv) {
  return Array.isArray(argv) && argv.length > 0 && argv.length <= 128 && !!argv[0] && argv.every(x => typeof x === 'string' && x.length <= 4096 && !x.includes('\0'));
}
async function execute(request) {
  const { id, argv } = request;
  if (Object.keys(request).length !== 2 || !Number.isSafeInteger(id) || !valid(argv)) return output(id, 1, '', 'Command refused');
  await new Promise(resolve => {
    let stdout = '', stderr = '', remaining = limit, ended = false;
    const child = spawn(argv[0], argv.slice(1), { cwd: '/workspace', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp' }, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const append = (chunk, stream) => { const text = chunk.toString().slice(0, remaining); remaining -= text.length; if (stream === 'stdout') stdout += text; else stderr += text; };
    const finish = code => { if (ended) return; ended = true; clearTimeout(timer); output(id, Number.isInteger(code) ? code : 1, stdout, stderr); resolve(); };
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} finish(124); }, 30000);
    child.stdout.on('data', chunk => append(chunk, 'stdout'));
    child.stderr.on('data', chunk => append(chunk, 'stderr'));
    child.on('error', () => finish(1));
    child.on('close', code => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} finish(code); });
  });
}
(async () => { for await (const line of input) { try { if (line.length > 1048576) throw new Error("oversize"); await execute(JSON.parse(line)); } catch { process.exitCode = 1; break; } } })();
`

/** Static command: no caller-supplied script or environment ever becomes a container entrypoint. */
export function personalWorkspaceWorkerCommand(): readonly string[] {
  return ['node', '-e', workerSource]
}

export function personalWorkspaceMcpTool() {
  return {
    name: tool,
    description: 'Execute argv in this run’s isolated /workspace; no provider or host access.',
    inputSchema: {
      type: 'object',
      properties: {
        argv: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 128 },
      },
      required: ['argv'],
      additionalProperties: false,
    },
  }
}
