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

## OpenCode Go for pi (#170)

**Offline contract, 2026-12-25. OpenCode Go remains disabled.** Owner decision 2026-12-26: the disabled implementation is evaluated separately; the real run is deferred to [#216](https://github.com/foomakers/foo-tag/issues/216), not passed or authorized.
Run `pnpm --filter @learnn/execution test opencode-go.contract.test.ts`.
The pinned pi 1.4.0 runs with an empty home and offline mode. Its temporary
provider entry selects `anthropic-messages` and the fixture model `minimax-m3`.
A local relay carries the POST and a synthetic capability to the Unix socket.
The existing Messages validator accepted the request. Pi read the scripted
reply and the meter recorded 10 input and 5 output tokens.

The local `@earendil-works/pi-ai` 1.4.0 catalogue
(`dist/providers/data/opencode-go.json`) specifies the Messages base
`https://opencode.ai/inference/go`. Its `opencode-go.js` and
`opencode-headers.js` use a per-conversation `x-opencode-session`.
The service contract uses that base with `/v1/messages`, the Messages
`x-api-key` and version headers and a FooTag user agent. The separate
credential probe targets `GET /inference/go/v1/usage` with bearer auth.
A public model listing cannot prove authorization. Treat these upstream
details and errors as **fixture assumptions** until separately verified.
See the [Go](https://opencode.ai/docs/console/go/) and
[harness](https://opencode.ai/docs/console/harnesses) references recorded
for #170.

The injected probe expects a JSON object with a `usage` object. Only a scripted transport supplies it. The [forwarder tests](../packages/execution/src/model-proxy/opencode-go-forwarder.test.ts) check headers, SSE redaction across chunks, refusal and rate limits. A separate in-memory run with the pinned pi client and the proxy gate exercised `minimax-m3`, `glm-5.3` and an unknown fixture ID. The fixture forces Messages for the selected ID. This does not establish actual model availability.

The [console tests](../apps/service/src/lambda/__tests__/console-settings.test.ts) exercise admin save, a pi binding, launcher arguments and the Messages gate in memory. The synthetic marker stayed out of responses, logs, SQLite, audit and the launch configuration. The meter recorded 10 input and 5 output tokens at zero spend even with a zero day limit. A simulated 401, 429 or transport exception failed without a second route. The next start after switch-off was refused.

The initial local pi socket probe above passed. Three additional Go socket integrations could not run here because the sandbox denied `listen` (EPERM). No container was inspected for Go.

No OpenCode Go request, Docker run, account check or billing check is part
of this evidence. The earlier Docker results above cover other routes.
