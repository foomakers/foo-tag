# Decision: Refinement issue write — credential-proxy write connector + operations-row-before-write ledger

## Date

2026-11-01

## Status

Active

## Category

Design

## Context

US-29 writes a sandbox refinement's refined body back to the repository's GitHub
issue (update or create). ADR-003/ADR-004 fix two invariants for every write: no
GitHub key in the sandbox (the write goes through the credential proxy) and an
`operations` row recorded before every external call (OP-01, External Operations
Integrity). The `connectors` package had only read connectors; the `integrity`
package was an empty placeholder; no write seam, operations ledger or
operations-row-before-write primitive existed yet.

## Decision

- **Connectors** — add the GitHub write surface: an explicit write allow-list
  (`updateIssue`, `createIssue`, `comment`; CN-01..04), a typed `ConnectorWrite`
  result (`refused`/`missing`/`unavailable`), a `CredentialProxy` seam, and
  `ProxyGitHubWriteApi` which holds NO token and reaches GitHub only through
  `proxy.execute` (AC-1). The proxy enforces the allowed-operation list (AC-3).
  `writeIdentity` derives a stable idempotency identity per logical write.
- **Integrity** — own the `external_operations` table (idempotency-keyed; distinct from main's run-audit `operations`; states
  `pending`/`succeeded`/`failed`/`uncertain`), an `OperationsStore`, and the
  `recordedWrite` primitive that records the row `pending` BEFORE the call and
  transitions it by outcome (AC-2/OP-01): resolves → succeeded, not-ok → failed,
  throws → uncertain (crash-boundary; reconciliation is epic #7, out of scope). A
  succeeded identity is not re-run — no silent duplicate.
- **Execution** — add `writeRefinedIssue` (Safe Agent Execution) orchestrating
  body validation (blank ⇒ failed row, no call), `recordedWrite` over the
  proxy-backed connector, and the issue link for the Slack thread (AC-4; the
  posting itself is #30). A missing/closed update target falls back to a recorded
  failure, never a blind create (edge boundary). Execution gains a `@learnn/integrity`
  dependency — already sanctioned by the context map (integrity provides to Safe
  Agent Execution).

## Consequences

- Testable end-to-end with fakes + in-memory SQLite (no `vi.mock`): a
  `FakeCredentialProxy` enforces the allow-list, models missing/closed targets and
  deduplicates by identity. The real GitHub-service and Slack-thread verification
  are external ACs, pending live verification (coordinated with #30).
- The credential proxy's service-side implementation and socket transport (#55)
  consume this `CredentialProxy` seam; no key ever lives in the sandbox.
