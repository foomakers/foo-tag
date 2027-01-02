import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  codexHostId,
  codexLoopbackAuthorize,
  codexLoopbackSignIn,
  type CodexRegistration,
} from '@learnn/execution'

interface LoginOptions {
  readonly hostId: string
  readonly openBrowser: (url: URL) => Promise<void>
  readonly fetch: typeof fetch
  readonly signal: AbortSignal
}

interface TransferChannel {
  readonly input: Readable
  readonly output: Writable
  readonly accepted: Promise<boolean>
}

/** Register locally and retain only account metadata for subsequent private, fresh sign-ins. */
export async function registerSharedCodex(options: LoginOptions) {
  const grant = await codexLoopbackSignIn(options)
  if (!grant) throw Error('ChatGPT sign-in refused')
  if ((await grant.disconnect()) !== 'revoked') throw Error('ChatGPT sign-in cleanup unconfirmed')
  return grant.registration
}

/** The local browser signs in and the loopback callback forwards its code over private SSH. */
export async function authorizeSharedCodex(
  channel: TransferChannel,
  options: Omit<LoginOptions, 'fetch'> & { readonly returning: CodexRegistration },
) {
  const input = createInterface({ input: channel.input, crlfDelay: Infinity })
  try {
    const [line] = await Promise.race([
      once(input, 'line', { signal: options.signal }),
      channel.accepted.then(() => []),
    ])
    const [nonce, codeChallenge, vmHostId, extra] = String(line).split(' ')
    if (
      !nonce ||
      !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
      !codeChallenge ||
      !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
      !codexHostId(vmHostId) ||
      !codexHostId(options.hostId) ||
      options.hostId.toLowerCase() === vmHostId.toLowerCase() ||
      extra !== undefined
    )
      throw Error('Private ChatGPT sign-in refused')
    return await codexLoopbackAuthorize(
      { ...options, clientId: options.returning.clientId, nonce, codeChallenge },
      async (payload, signal) => {
        const aborted = once(signal, 'abort').then(() => false)
        channel.output.end(payload)
        return Promise.race([channel.accepted, aborted])
      },
    )
  } finally {
    input.close()
    channel.output.end()
  }
}
