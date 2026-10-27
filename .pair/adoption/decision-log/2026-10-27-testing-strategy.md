# Decision: Testing strategy

## Date

2026-10-27

## Status

Active

## Category

Tooling Preference

## Context

Bootstrap testing assessment. The PRD requires acceptance tests T01–T21, failure injection at boundaries and contract tests with the real pi. The owner asked for fast persistence tests (in-memory SQLite) and set the standard: test everything that can be tested, following the pyramid from unit to integration, without an enforced coverage threshold. In a follow-up the owner required no mocks for tests: reusable stubs and fakes at every level up to E2E, organized as in the pair monorepo (per-package `src/test-utils/`, same interface as the real service, injected by construction, exported for reuse).

## Decision

Vitest v5.0 adopted as testing framework, with `@vitest/coverage-v8` v5.0 for reporting and no enforced coverage threshold. Pyramid unit ~70% / integration ~20% / contract-E2E ~10%. In-memory SQLite with real migrations instead of data-layer mocks; reusable fakes in each package's `src/test-utils/` (in-memory SQLite, fake Slack, fake connectors, scripted pi) implementing the real interfaces, exported for reuse, self-tested, with failure injection; no `vi.mock`/`vi.fn`/`vi.spyOn` (target zero); contract tests outside the fast gate; test-first for stories and bugs.

## Alternatives Considered

- **Jest**: slower, less mature ESM support.
- **Coverage threshold on security-critical packages (90%)**: proposed, not chosen — the owner prefers the pyramid standard over a numeric gate.
- **Vitest mocks (`vi.mock`, `vi.fn`, `vi.spyOn`)**: avoided — stubs injected by construction keep tests readable and refactor-safe.
- **Mocking the database layer**: rejected, in-memory SQLite is faster to write and closer to production.

## Consequences

Coverage guardrail stays disabled in way-of-working. Contract tests need test accounts for Linear and GitHub. Code must accept its dependencies by construction; each external dependency that tests replace gets a small interface implemented by both the real service and its fake (this is the only place interfaces are required, consistent with ADR-001).

## Adoption Impact

- `adoption/tech/tech-stack.md`: Testing section.
