# Decision: Every increment released on real services; local work in isolation with fakes

## Date

2026-10-27

## Status

Active (amended 2026-10-27 — increments on real services, dogfooding on learnn-tag; replaces "integrate at the end")

## Category

Process Decision

## Context

First version: develop on macOS against fakes and wire the real services only at the end, with throw-away spikes for gates A and B. During the brainstorm on initiative #1 the owner decided that every increment is a releasable product increment used on real services, starting with learnn-tag itself as the first enabled repository; stories are product increments, never throw-away spikes. The owner also clarified that local development and testing must not require integrating everything.

## Decision

- **Release**: every increment (epics #4–#8) is released and used on the real services — dogfooding on `learnn-com/learnn-tag` (PM: GitHub Projects), then `learnn-com/learnn` (Linear), then `learnn-com/website`.
- **Gates**: gates A and B are verified by the increments that introduce the parts under test (E1 #4: Slack, GitHub, Anthropic; #52: Managed Agents sandbox; #7: crash and restore; #6: pi RPC, container isolation; #8: Linear). No throw-away spikes.
- **Local work in isolation**: developing and testing locally never requires integrating everything. Each package works in isolation against the reusable fakes in its `test-utils` (Slack, GitHub, Linear, Anthropic, Docker runtime, pi), selected by configuration in a `dev` profile; automated tests use the same fakes.

## Alternatives Considered

- **Fakes everywhere, integration at the end (first version)**: replaced — late integration risk and no early product use.
- **Throw-away spikes for gates A/B**: rejected — stories are product increments.
- **Real services required for every local run**: rejected — slows development and couples work to external accounts.

## Consequences

Every external dependency keeps a small interface implemented by the real client and its fake. Each epic's definition of done includes running on the real services for the repositories in scope. Real credentials are needed from E1 (Slack app, GitHub App, Anthropic key) on the developer machine.

## Adoption Impact

- `adoption/tech/infrastructure.md`: Development environment.
- `adoption/product/PRD.md`: timeline and risks.
