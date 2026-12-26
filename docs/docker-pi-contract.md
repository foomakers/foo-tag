# Docker pi contract for #26

On 2026-12-12, both runs used Docker Engine 29.1.3 on Ubuntu 24.04 ARM64,
Node 24.15.0 and pi 1.4.0. The service and daemon ran in the same Linux VM
so the container could use the bind-mounted Unix socket at
`/run/model-proxy.sock`. A scripted Anthropic transport served the response.

| PR #91 commit | Result |
| --- | --- |
| `e9b5cbd840b85db117c1cf544f23a7e35a80ca9c` | 1 passed. Pi returned `socket reply`, settled without aborting and produced one upstream call and one forward audit row. |
| `8c16818a1a56b8f4f529bd25f223e4e39b6a7d45` | 1 passed with live inspection. Only loopback and the model socket were present. Direct TCP failed with `ENETUNREACH`. The clean scan found no marker. The control detected the marker in argv, environment and a file. |

Run from the checkout with dependencies installed. The test creates a temporary
SQLite file, a credential socket that rejects requests and the leased model
socket. The final image omits the Node image's extra environment variables
to satisfy the isolation profile. It needs no Anthropic credentials.

```sh
docker build -t learnn-pi:1.4.0 - <<'DOCKERFILE'
FROM node:24.15.0-bookworm-slim AS pi
RUN npm install -g @earendil-works/pi-coding-agent@1.4.0 --no-audit --no-fund && npm cache clean --force
FROM scratch
COPY --from=pi / /
DOCKERFILE
docker run --rm --network none --user 10001:10001 --env HOME=/tmp learnn-pi:1.4.0 pi --version
workspace=$(mktemp -d)
trap 'rmdir "$workspace"' EXIT
chmod 755 "$workspace"
PI_REAL_CONTRACT=1 PI_IMAGE=learnn-pi:1.4.0 PI_WORKSPACE="$workspace" PI_SOCKET_ROOT=/tmp \
  pnpm --filter @learnn/execution test real-pi.contract.test.ts
```

## Three provider routes (#163)

On 2026-12-24 the contract ran again with Docker Engine 29.5.2 on Ubuntu 24.04 ARM64, Node 24.15.0 and pi 1.4.0, inside the Docker VM. **Scripted evidence**: no provider was called.

| Route | Endpoint reached by the service | Result |
| --- | --- | --- |
| No environment | Anthropic `/v1/messages` | passed |
| Anthropic, effort `low` | Anthropic `/v1/messages` | passed |
| OpenAI, effort `low` | OpenAI `/v1/responses` | passed |
| OpenRouter, a model without effort | OpenRouter `/api/v1/responses` | passed |

Each run asserts one upstream call with the service key, one `forward` audit row, only loopback and the two sockets in the container, and no key in argv, environment or files.

What pi sends and the service accepts:

| | Anthropic | OpenAI and OpenRouter |
| --- | --- | --- |
| Format | Messages API | Responses API, `store: false` |
| Effort | `output_config.effort`; a thinking budget on older models | `reasoning.effort`; the service drops the summary request |
| Without an effort | pi's own level | `medium` for a model that takes one, none otherwise |
| Refused | other model or effort, `fallbacks`, MCP servers, hosted tools, unknown betas | other model or effort, any field pi does not send (`models`, `provider`, `service_tier`, `previous_response_id`), hosted tools |
| Input checked | the model's `max_input_tokens` when a limit is set | the configured `inputLimit`, always |
| No usage reported | not charged | request bytes, at most `inputLimit`, plus the requested output |

`real-pi-routes.integration.test.ts` runs the same pinned pi without Docker on every CI run: a tool call, the setup script and one usage record per generation. `budget-proxy.integration.test.ts` covers exact fit, over-limit, missing tariff, monthly cap and a provider switched off.

## Egress socket (#167)

An environment with network rules adds a third read-only socket, `/run/egress-proxy.sock`. The container still has only loopback. Without rules the container is the one above.

On 2026-12-25, the isolation test and all five real pi cases passed on Docker Engine 29.5.2, Ubuntu 24.04 ARM64, Node 24.15.0 and pi 1.4.0. With rules enabled, pi starts with `--offline` to skip its catalog requests to `pi.dev`. Under `none`, the scripted model and Connector calls completed without an egress denial. Under `allowlist`, the test proxy forwarded an allowed CONNECT to a test double and recorded one refusal for a blocked host.

Run both suites on the Docker host with the image and workspace above.

```sh
PI_ISOLATION_INTEGRATION=1 PI_REAL_CONTRACT=1 PI_IMAGE=learnn-pi:1.4.0 \
  PI_WORKSPACE="$workspace" PI_SOCKET_ROOT=/tmp \
  pnpm --filter @learnn/execution test isolation.integration.test.ts real-pi.contract.test.ts
```

| Case | Expected | Covered by |
| --- | --- | --- |
| Proxy probe before pi starts | 403 from inside the container, else nothing starts | `isolation.integration.test.ts` (opt-in), `isolation-self-test.test.ts` |
| Allowed host, port 80 or 443, public address | forwarded to the address that was checked | `egress-proxy/policy.test.ts`, `server.test.ts` |
| Blocked host or port, private, loopback or metadata address | 403, one denial with run, host, port and reason | `egress-proxy/policy.test.ts`, `socket.test.ts` |
| Socket cannot open | `egress-unavailable`, no container | `docker-pi/egress-lease.test.ts` |
