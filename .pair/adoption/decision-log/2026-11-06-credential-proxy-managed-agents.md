# Decision: credential proxy for Managed Agents — in `execution`, HMAC capability tokens, thin MCP-over-HTTP, cloudflared tunnel

## Date

2026-11-06

## Status

Active

## Category

Design

## Context

#55: no credential proxy existed on `main` (`packages/credential-proxy` has no sources). Managed Agents reaches only HTTP/MCP; no company key may enter the session (ADR-004, SEC-03).

## Decision

- Proxy lives in `packages/execution/src/credential-proxy/` (no new package); real keys are read via a `KeyStore` seam (service env), connectors behind an `Upstream` seam.
- Capability = HMAC-SHA256 signed `{jobId, runId, generation, expiresAt}`; in-process verify, revoke set on stop/terminal. Not a shared secret per se: bound + expiring.
- One pipeline (verify → grant → inject → forward), fail-closed, every outcome audited with a body-free record (typed, no body field). The audit sink is a seam; `SqliteAuditSink` persists to the execution-owned `proxy_audit` table (no body column).
- MCP transport is a minimal JSON-RPC handler (`initialize`, `tools/list`, `tools/call`) over loopback HTTP; no MCP library dependency. Bearer token required for every method.
- Tunnel: cloudflared quick tunnel behind a `TunnelLauncher` seam; drop surfaces as `TunnelDroppedError`.
- `SessionDefinition.mcp` carries `{url, token}` only; the provider revokes the capability on stop/terminal/open failure.
- Not verified here: a real Managed Agents session and real cloudflared (external — pending live verification).
