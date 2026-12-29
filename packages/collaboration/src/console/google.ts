export interface CodeExchange {
  code: string
  verifier: string
  redirectUri: string
}

export interface GooglePort {
  /** Exchange an authorization code for the ID token claims, not yet validated. */
  exchangeCode(request: CodeExchange): Promise<Record<string, unknown>>
}

/** Google's token endpoint. Errors carry fixed text and the HTTP status only: bodies and causes may hold secrets. */
export function googleOverFetch(opts: {
  googleClientId: string
  googleClientSecret: string
  fetch?: typeof globalThis.fetch
}): GooglePort {
  const send = opts.fetch ?? globalThis.fetch
  return {
    async exchangeCode({ code, verifier, redirectUri }) {
      const res = await send('https://oauth2.googleapis.com/token', {
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: opts.googleClientId,
          client_secret: opts.googleClientSecret,
          redirect_uri: redirectUri,
        }),
      }).catch(() => undefined)
      if (!res) throw new Error('google token exchange: no response')
      if (!res.ok) throw new Error(`google token exchange: HTTP ${res.status}`)
      const claims = await res
        .json()
        .then(readClaims)
        .catch(() => undefined)
      if (typeof claims !== 'object' || claims === null)
        throw new Error('google token exchange: no readable ID token')
      return claims as Record<string, unknown>
    },
  }
}

/** The signature is not checked: the token comes straight from Google over TLS (OpenID Connect Core 3.1.3.7). */
function readClaims(body: unknown): unknown {
  const payload = (body as { id_token: string }).id_token.split('.')[1] ?? ''
  return JSON.parse(Buffer.from(payload, 'base64url').toString())
}
