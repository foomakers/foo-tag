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
