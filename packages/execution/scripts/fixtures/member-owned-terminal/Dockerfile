# Offline acceptance ONLY. Never push, deploy or use this synthetic auth executable in production.
FROM node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d
COPY --chmod=0555 synthetic-claude /usr/local/bin/synthetic-claude
COPY --chmod=0555 synthetic-claude /usr/local/bin/synthetic-claude-pending
