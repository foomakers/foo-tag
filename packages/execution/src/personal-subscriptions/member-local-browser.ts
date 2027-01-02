import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { ownedLocalTerminal, type LocalMemberIdentity } from './member-local-terminal.js'

const browser = '/usr/bin/xdg-open'

function localAuthorization(url: URL) {
  return (
    url.origin === 'https://auth.openai.com' &&
    url.pathname === '/api/accounts/authorize' &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.searchParams.getAll('redirect_uri').length === 1 &&
    /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(url.searchParams.get('redirect_uri') ?? '')
  )
}

async function checkRuntime(runtime: string, uid: number) {
  const info = await lstat(runtime)
  if (
    !info.isDirectory() ||
    info.uid !== uid ||
    info.mode & 0o077 ||
    (await realpath(runtime)) !== runtime
  )
    throw Error('Private member desktop unavailable')
}

async function desktopEnvironment(member: LocalMemberIdentity) {
  const runtime = `/run/user/${member.uid}`
  const display = process.env['DISPLAY'] ?? ''
  const wayland = process.env['WAYLAND_DISPLAY'] ?? ''
  const localX11 = /^:\d+(\.\d+)?$/.test(display)
  const localWayland = /^wayland-\d+$/.test(wayland)
  if (!localX11 && !localWayland) throw Error('Private member desktop unavailable')
  await checkRuntime(runtime, member.uid)
  const local = localX11 ? { DISPLAY: display } : {}
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: userInfo().homedir,
    LANG: 'C.UTF-8',
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
    ...local,
    ...(localWayland && { WAYLAND_DISPLAY: wayland }),
  }
}

/** No remote browser link/transcript, no shell or arbitrary opener. Use the member's native desktop. */
export async function openLocalCodexBrowser(
  member: LocalMemberIdentity,
  url: URL,
  signal: AbortSignal,
) {
  if (signal.aborted || !ownedLocalTerminal(member) || !localAuthorization(url))
    throw Error('Private browser refused')
  const env = await desktopEnvironment(member)
  const binary = await lstat(browser)
  if (
    !binary.isFile() ||
    binary.uid !== 0 ||
    binary.mode & 0o022 ||
    (await realpath(browser)) !== browser ||
    !ownedLocalTerminal(member) ||
    signal.aborted
  )
    throw Error('Private browser refused')
  // The authorization URL carries PKCE challenge/state, not a credential. Never print it or capture output.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(browser, [url.href], { env, stdio: 'ignore', shell: false })
    child.unref()
    child.once('error', () => reject(Error('Private browser unavailable')))
    child.once('close', code =>
      code === 0 ? resolve() : reject(Error('Private browser unavailable')),
    )
  })
}
