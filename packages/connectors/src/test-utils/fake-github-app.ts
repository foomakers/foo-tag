import { generateKeyPairSync, verify } from 'node:crypto'
import type { GitHubAppMissingCause } from '../github/clone-source.js'

/** One RSA pair, as GitHub gives an App. */
export const appKey = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
export type AppKey = ReturnType<typeof appKey>

export interface FakeApp {
  id: string
  name: string
  slug: string
  /** Every private key GitHub still accepts, by the label its tokens carry. */
  keys: Record<string, AppKey>
}

/**
 * GitHub's side of an App: it checks the signature of each JWT, so a pair is accepted only when
 * the key belongs to the App. A token reads `ghs_<app id>_<key label>_<use count>`.
 */
export class FakeGitHubApp {
  /** `down` answers 503, `stalled` never answers. */
  network: 'up' | 'down' | 'stalled' = 'up'
  /** Repositories the App can see and those it cannot; any other is not installed. */
  readonly repositories: Record<string, 'installed' | 'down' | GitHubAppMissingCause> = {}
  /** App-authenticated calls, in order. */
  readonly calls: string[] = []
  /** Every other call, with the credentials it carried. */
  readonly reads: { path: string; auth: string | null }[] = []
  answer: (request: Request) => Response | Promise<Response> = () =>
    Response.json({}, { status: 404 })
  private minted = 0

  constructor(readonly apps: FakeApp[]) {}

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const { pathname } = new URL(request.url)
    const installation = /^\/repos\/(.+)\/installation$/.exec(pathname)?.[1]
    const auth = request.headers.get('authorization')
    if (!pathname.startsWith('/app') && !installation) {
      this.reads.push({ path: pathname, auth })
      return this.answer(request)
    }
    this.calls.push(`${request.method} ${pathname}`)
    if (this.network === 'stalled') return new Promise(() => {})
    if (this.network === 'down') return Response.json({}, { status: 503 })
    return this.asApp(request, auth, installation)
  }

  private async asApp(request: Request, auth: string | null, installation: string | undefined) {
    const signer = this.signer(auth?.split(' ')[1] ?? '')
    if (typeof signer === 'number') return Response.json({}, { status: signer })
    if (new URL(request.url).pathname === '/app') {
      const { id, name, slug } = signer.app
      return Response.json({ id: Number(id), name, slug })
    }
    if (installation) return this.installation(installation)
    const { permissions } = (await request.json()) as { permissions: object }
    return Response.json(
      {
        token: `ghs_${signer.app.id}_${signer.label}_${++this.minted}`,
        expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        permissions,
      },
      { status: 201 },
    )
  }

  private installation(repo: string): Response {
    const state = this.repositories[repo] ?? 'not-installed'
    if (state === 'not-installed') return Response.json({}, { status: 404 })
    if (state === 'down') return Response.json({}, { status: 503 })
    return Response.json({
      id: 17,
      suspended_at: state === 'suspended' ? '2026-12-01T00:00:00Z' : null,
      permissions: {
        contents: 'read',
        metadata: 'read',
        issues: state === 'permission-not-granted' ? 'read' : 'write',
      },
    })
  }

  /** GitHub answers 404 for an App that does not exist and 401 for a key that is not the App's. */
  private signer(jwt: string): { app: FakeApp; label: string } | 401 | 404 {
    const [header, payload, signature = ''] = jwt.split('.')
    if (!payload) return 401
    const { iss } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss: unknown }
    const app = this.apps.find(a => a.id === String(iss))
    if (!app) return 404
    const signed = Buffer.from(`${header}.${payload}`)
    const label = Object.keys(app.keys).find(name =>
      verify(
        'RSA-SHA256',
        signed,
        app.keys[name]?.publicKey ?? '',
        Buffer.from(signature, 'base64url'),
      ),
    )
    return label ? { app, label } : 401
  }
}
