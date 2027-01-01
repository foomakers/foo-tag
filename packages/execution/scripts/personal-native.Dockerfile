# The build context contains the unmodified Claude binary verified against its signed release manifest.
FROM node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d
COPY --chown=0:0 --chmod=0555 claude /usr/local/bin/claude
RUN --network=none test "$(claude --version)" = '2.1.358 (Claude Code)'
