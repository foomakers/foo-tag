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
