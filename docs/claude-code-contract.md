# Claude Code sandbox contract

On 2026-12-25, the real `@anthropic-ai/claude-code@2.1.358` ran headless
in Docker Engine 29.5.2 on Linux ARM64, with Node 24.15.0. The service and
daemon shared the same VM. The Anthropic SDK used a scripted transport and
a synthetic service key, as in the [pi contract](docker-pi-contract.md).
No live account or subscription was used.

## Probe before integration

The probe used the repository's Docker lifecycle and model gate from
`feccd5e6`. Claude Code ran in print mode with bare settings, strict MCP
configuration, disabled slash commands and no session persistence. The
client addressed a loopback listener relaying to `/run/model-proxy.sock`.
The credential socket refused every request.

| Run | Observation |
| --- | --- |
| Existing pi rules | The run capability matched. The gate audited `refused-provider` on `POST /v1/messages?beta=true`. No upstream call. |
| Temporary Claude Code rules | With the observed betas allowed, the same model and effort passed. The service authenticated the token count and one generation. One `forward` audit event, `socket reply` over stream JSON, 10 input and 5 output tokens. |

The model was `claude-sonnet-4-6`, effort `low`. The client declared
`Edit` and `Read` and sent these betas together.

- `claude-code-20250219`
- `interleaved-thinking-2025-05-14`
- `context-management-2025-06-27`
- `thinking-token-count-2026-05-13`
- `effort-2025-11-24`
- `thinking-display-updates-2026-08-18`

## Isolation evidence

Both runs used the ADR-003 profile, UID 10001, a read-only root, only
loopback and two proxy sockets. Direct TCP returned `ENETUNREACH`. A
repository setting that would redirect the client had no effect and its
session hook left no file.

During the model request the inspector found the client running. The key
marker was absent from process arguments, environment, readable image and
workspace files, the sandbox request, upstream bodies and client output.
A positive control planted the marker in arguments, environment and a file.
The inspector detected all three. Only the service held the upstream key.

## Integrated run

The same Linux host ran the production launcher, Docker lifecycle and model
proxy with Claude Code 2.1.358 and the scripted SDK transport. The service
authenticated the token count and one Messages request. Claude Code returned
`socket reply`. The audit recorded one `forward`. The usage record contained
10 input and 5 output tokens. All four pi contract cases passed too.

Claude Code’s `ANTHROPIC_API_KEY` variable carried only the run capability.
The service used the synthetic upstream key in the provider authentication
header. Its marker was absent from the sandbox scan, job request, provider
bodies, events, audit and usage. The positive control again found it in
arguments, environment and a file. The sandbox had only `lo` and the two
expected sockets. The planted project hook did not run. The setup script’s
output stayed out of the event stream.

## Reproduce

Use a disposable Linux host with the Docker daemon and service on that same
host. Install workspace dependencies and build the execution package and its
dependencies first. The build needs access to the Node image and npm. The
test creates its own temporary workspace and an in-memory SQLite store.

```sh
pnpm install --frozen-lockfile
pnpm --filter @learnn/execution... run build
AGENT_BUILD_CONTRACT=1 pnpm --filter @learnn/execution test src/agents/install.test.ts
CLAUDE_CODE_REAL_CONTRACT=1 pnpm --filter @learnn/execution test real-claude-code.contract.test.ts
```

The first test deliberately supplies an invalid Dockerfile, checks the
stored failure and retries with the pinned recipe. It leaves
`foo-claude-code:2.1.358` on the test daemon for the second test. Neither
test needs provider credentials. They verify the client and service
boundary. Live Anthropic billing, AWS delivery and Google sign-in remain
unverified.
