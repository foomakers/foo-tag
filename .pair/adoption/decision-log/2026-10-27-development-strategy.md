# Decision: Develop on macOS against fakes, integrate at the end

## Date

2026-10-27

## Status

Active

## Category

Process Decision

## Context

The owner wants to develop everything on the macOS development machine, with stubs where needed, and integrate the real services only at the end. The PRD puts gates A (compatibility) and B (isolation and recovery) at the end of week 1 to stop the project early if an assumption fails.

## Decision

Week 1: gates A and B run as short, throw-away spikes against the real services (pi RPC, Slack, Linear, GitHub App clone, Docker isolation, crash and restore) only to verify the assumptions. Weeks 2-5: all product development on macOS in a `dev` profile where every external dependency is replaced by its reusable fake (`test-utils` of the owning package) selected by configuration. Real integrations are wired at the end of week 5, before gate C, with contract tests against the real services.

## Alternatives Considered

- **Fakes everywhere, gates only at the end**: rejected — a failing assumption (container isolation, pi RPC) would surface after five weeks of building on it.
- **Real services from day one**: rejected by the owner — slower development, external accounts needed for every change.

## Consequences

Every external dependency gets a small interface implemented by the real client and by its fake; the fakes double as the test doubles of the testing strategy. Spike code is not merged into product code.

## Adoption Impact

- `adoption/tech/infrastructure.md`: Development environment.
- `adoption/product/PRD.md`: timeline (phases 1-2) and risks.
