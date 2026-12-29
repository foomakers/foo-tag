# ADR-015 — Web console and identity: static site + API Lambda on one origin, Google sign-in

## Status

Accepted (decision taken in story #154; human approval at PR review, risk:red)

## Date

2026-12-23

## Context

Settings live in files and env vars. Initiative #145 adds a web console; #154 delivers its sign-in and shell, the pages follow (#155–#160). It needs hosting, an identity for company members and a session the server can end. The stack is serverless ([ADR-011](./adr-011-lambda-sqs-fifo-transport.md)) on DynamoDB ([ADR-010](./adr-010-dynamodb-storage-adapter.md)) behind storage ports ([ADR-009](./adr-009-storage-ports.md)). Revisits the Slack-only interface ([decision log 2026-10-27](../../decision-log/2026-10-27-ux-ui-slack-interface.md)).

## Options Considered

1. **Site on Cloudflare Pages, API on AWS**: reuses the website hosting, but two sites: the session cookie would be cross-site.
2. **One Lambda serving site and API**: one origin, but every asset is an invocation.
3. **S3 + CloudFront, API Lambda under `/api/*`** (chosen): one origin, static assets cached, API isolated.

Session: a signed stateless cookie cannot be revoked and carries stale roles; a server-side session can end and reads the user on every call (chosen). Sign-in: an OIDC/JWT library adds a dependency for one provider and one flow; not needed (see Decision).

## Decision

- **Hosting**: `apps/console` (Vite, React 19, Tailwind, `@learnn/brand`) is a static site in a private S3 bucket (origin access control) behind CloudFront. `/api/*` goes to a third Lambda of `ServerlessStack`, uncached, cookies and `Origin` forwarded. Generated CloudFront domain in v1.
- **Sign-in**: Google authorization-code flow with PKCE, state and nonce, over `fetch`. The ID token comes straight from Google's token endpoint over TLS, so its claims are validated without checking the signature (OpenID Connect Core 3.1.3.7): `iss`, `aud`, `exp`, `nonce`, `hd` = company domain, `email_verified` = true. The `hd` request parameter is only a hint; the email suffix is never used.
- **Attempt**: state, nonce, verifier and return path live in a 10-minute `HttpOnly` cookie, cleared by the callback whatever its outcome. A replayed callback finds no attempt; Google refuses a reused code.
- **Session**: random 256-bit opaque token in the cookie; the store keeps only its SHA-256 hash, the user id and the expiry (8 hours from sign-in, no renewal, `CONSOLE_SESSION_HOURS`). Expiry is checked on read; DynamoDB TTL only cleans up. Sign-out deletes this session, not the Google one nor other devices.
- **Cookies**: `__Host-` prefix, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`. `Lax` because links from chat and Google's redirect are cross-site navigations; a POST needs `Origin` = console URL.
- **Roles**: sign-in grants none (#156). The first sign-in records the user, keyed by Google `sub`.
- **Placement**: rules in `packages/collaboration/src/console`, port `ConsoleIdentityStore` in `CollaborationStore`, thin handler in `apps/service/src/lambda/console.ts`.
- **Configuration**: `CONSOLE_GOOGLE_CLIENT_ID`, `CONSOLE_GOOGLE_CLIENT_SECRET`, `CONSOLE_COMPANY_DOMAIN`, `CONSOLE_URL` in the SSM env parameter of ADR-011. They are parsed only by the console Lambda, so a console mistake never stops chat. Missing or invalid ⇒ no sign-in.
- **Console → service handoff** (shape only; grant and first message kind in #155): the API Lambda sends to the FIFO queue of ADR-011, as the ingress does: one `QueueMessage` kind per action, group id = conversation key, dedup id = action id. The console never calls chat APIs or the worker. Exception since #160: the dashboard's read-only client probes ([ADL](../../decision-log/2026-12-24-dashboard-running-work.md)). Since #176: the read-only lookup of a channel to link ([ADL](../../decision-log/2026-12-24-link-channels-from-console.md)).

### API

| Route | Session | Answer |
| --- | --- | --- |
| `GET /api/auth/start?return=<path>` | no | 302 to Google, sets the attempt cookie |
| `GET /api/auth/callback` | no | 302 to the return path with the session cookie; `/access-refused`; or `/sign-in?error=retry` |
| `GET /api/session` | yes | 200 `{ "user": { "email", "name" } }` |
| `POST /api/auth/sign-out` | yes | 204, session deleted, cookie cleared |
| any other `/api/*` | yes | 404 |

No valid session ⇒ 401 `{ "error": "unauthorized" }` before any handler runs. POST with a foreign or missing `Origin` ⇒ 403. Missing configuration or store failure ⇒ 503, or `/sign-in?error=retry` on the two sign-in routes. A return path that is not same-origin becomes `/`.

## Consequences

- Positive: one origin, no CORS; sessions end server-side; no new runtime dependency on the server.
- The API Function URL is reachable outside CloudFront: session and `Origin` checks are the gate, concurrency is capped.
- An account removed from Google keeps its session until expiry (at most 8 hours).
- `CONSOLE_URL` is known only after the first deploy: deploy, then configure.
- Removing the console resources from the stack leaves chat untouched.
- Real AWS and Google are not exercised in CI; the owner check is in the deploy runbook.

## Adoption Impact

`architecture.md`, `tech-stack.md`, `infrastructure.md`, `risk-matrix.md`, `ux-ui.md`, `boundedcontext/collaboration.md`, `docs/runbook-deploy.md` updated.
