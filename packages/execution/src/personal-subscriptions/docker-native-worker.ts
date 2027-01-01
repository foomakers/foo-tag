/** Trusted, static container command. Native arguments and any credential arrive only over attached stdin. */
export const dockerNativeWorker = String.raw`
const { spawn } = require('node:child_process');
const { lstat, realpath, readFile, readdir } = require('node:fs/promises');
const { createInterface } = require('node:readline');
const { createServer, connect } = require('node:net');
const { once } = require('node:events');
const { join } = require('node:path');
const [provider, binary, bridge, dev, ino, mode] = process.argv.slice(1);
const home = process.cwd();
const abort = () => { process.exitCode = 1; process.stdin.destroy(); };
async function verify() {
  const h = await lstat(home, { bigint: true }), b = await lstat(binary);
  const status = await readFile('/proc/self/status', 'utf8'), network = await readdir('/sys/class/net');
  if (process.getuid() === 0 || (h.mode & 0o077n) || h.uid !== BigInt(process.getuid()) || !h.isDirectory() ||
      h.dev.toString() !== dev || h.ino.toString() !== ino || network.length !== 1 || network[0] !== 'lo' ||
      !/CapEff:\s*0{16}/.test(status) || !/NoNewPrivs:\s*1/.test(status) ||
      !b.isFile() || (b.mode & 0o022) || await realpath(home) !== home || await realpath(binary) !== binary)
    throw Error('native boundary refused');
}
async function proxy() {
  if (bridge !== 'unix-egress') return undefined;
  const path = join(home, 'provider-egress.sock');
  const info = await lstat(path);
  if (!info.isSocket() || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error('egress socket refused');
  const sockets = new Set();
  const server = createServer(client => {
    const upstream = connect({ path }); sockets.add(client); sockets.add(upstream);
    const close = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('error', close); upstream.on('error', close); client.on('close', close); upstream.on('close', close);
    client.pipe(upstream); upstream.pipe(client);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => { for (const s of sockets) s.destroy(); server.close(); } };
}
function validMessage(input) {
  return input && Array.isArray(input.args) && input.args.length <= 128 &&
    input.args.every(a => typeof a === 'string' && a.length <= 131072 && !a.includes('\0')) &&
    (input.prompt === undefined || (typeof input.prompt === 'string' && input.prompt.length <= 1048576)) &&
    (input.codexToken === undefined || (provider === 'codex' && typeof input.codexToken === 'string' && input.codexToken.length <= 131072));
}
function nativeEnvironment(egress) {
  const env = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' };
  if (provider === 'codex') env.CODEX_HOME = home;
  else if (provider === 'claude-code') { env.CLAUDE_CONFIG_DIR = home; env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'; env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'; }
  else throw Error('provider refused');
  if (egress) { env.HTTP_PROXY = egress.url; env.HTTPS_PROXY = egress.url; }
  return env;
}
async function terminalLogin() {
  if (provider !== 'claude-code' || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)
    throw Error('private terminal refused');
  const egress = await proxy();
  const env = { ...nativeEnvironment(egress), TERM: 'xterm-256color' };
  // Stdio goes directly to the native PTY; no input parser, output capture or transcript.
  const child = spawn(binary, ['auth', 'login'], { cwd: home, env, shell: false, stdio: 'inherit' });
  child.on('error', () => { process.exitCode = 1; egress?.close(); });
  child.on('close', code => { process.exitCode = code ?? 1; egress?.close(); });
}
async function main() {
  await verify();
  if (mode === 'member-login') return terminalLogin();
  if (mode !== undefined) throw Error('native mode refused');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const stream = lines[Symbol.asyncIterator]();
  const first = await stream.next();
  if (first.done || first.value.length > 2097152) throw Error('native request refused');
  const req = JSON.parse(first.value); if (!validMessage(req)) throw Error('native request refused');
  const egress = await proxy();
  const env = nativeEnvironment(egress);
  if (req.codexToken) env.ACCESS_TOKEN = req.codexToken;
  const child = spawn(binary, req.args, { cwd: home, env, shell: false, stdio: ['pipe','pipe','pipe'] });
  child.stderr.resume(); child.stdin.on('error', () => {}); child.stdout.pipe(process.stdout, { end: false });
  child.on('error', () => { abort(); egress?.close(); });
  child.on('close', code => { process.exitCode = code ?? 1; lines.close(); process.stdin.destroy(); egress?.close(); });
  if (req.prompt !== undefined) { child.stdin.end(req.prompt); } else {
    for await (const line of stream) { if (line.length > 1048576 || child.stdin.destroyed) break; child.stdin.write(line + '\n'); }
    child.stdin.end();
  }
}
main().catch(() => abort());
`
