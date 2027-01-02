ARG WORKSPACE_IMAGE=learnn-pi:1.4.0

FROM node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d AS claude
COPY --chown=0:0 --chmod=0555 claude /usr/local/bin/claude
RUN --network=none test "$(claude --version)" = '2.1.358 (Claude Code)'

FROM claude AS shared
COPY --chown=0:0 --chmod=0555 codex /usr/local/bin/codex
RUN --network=none test "$(codex --version)" = 'codex-cli 0.180.0'

FROM ${WORKSPACE_IMAGE} AS codex-workspace
USER root
COPY --chown=0:0 --chmod=0555 codex /usr/local/bin/codex
USER 10001:10001
RUN --network=none test "$(codex --version)" = 'codex-cli 0.180.0'

FROM claude AS default
