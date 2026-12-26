# ADR: Sandbox provider abstraction — Managed Agents first, Docker + pi second

## Status

Accepted (amended 2026-12-25 — [ADR-024](./adr-024-agents-plugin-model.md) defines Docker agents sharing a provider, following [ADR-019](./adr-019-environments.md) and [ADR-021](./adr-021-sandbox-start-from-environment.md))

Amended by [ADR-025](./adr-025-sandbox-outlives-its-run.md) for sandbox reuse across runs.

## Date

2026-10-27 (amended 2026-12-24 and 2026-12-25)

## Context

- ADR-003 chose one Docker container per job running pi, with our own isolation profile, model proxy and host.
- Claude Managed Agents (beta, `managed-agents-2026-04-01`) offers an Anthropic-managed cloud sandbox per session with the repository mounted, skills loaded from the repository, network rules and the agent loop, which removes most of the sandbox work (isolation profile, pi adapter, model proxy, sandbox host).
- The owner wants both options configurable at steady state, Managed Agents released first to deliver sooner, and pi kept for multi-model use later. A first version that runs only Claude is acceptable.

## Options Considered

### Option 1: Docker + pi only (ADR-003)

- **Description**: as refined so far.
- **Pros**: full control, multi-model through pi, data stays on our host.
- **Cons**: the most expensive part of the POC to build and prove (gate B).

### Option 2: Managed Agents only

- **Description**: every job is a Managed Agents session.
- **Pros**: fastest delivery, no sandbox infrastructure.
- **Cons**: Claude only, beta API, data retained by Anthropic, vendor lock-in.

### Option 3: Provider abstraction with both, Managed Agents first

- **Description**: the `execution` context exposes one sandbox-provider interface (start job, send input, events, stop, result) with two implementations, `managed-agents` and `docker-pi`, selected by configuration (global, overridable per channel). _Amended by [ADR-021](./adr-021-sandbox-start-from-environment.md): the agent of the thread's effective environment selects; the configuration seeds the environments once and decides only without any._
- **Pros**: early delivery with Managed Agents; Docker + pi stays available for multi-model and data-locality needs.
- **Cons**: two implementations to keep behind one contract.

## Decision

Under [ADR-024](./adr-024-agents-plugin-model.md), an agent is a definition. Pi and Claude Code share the `docker-pi` provider with separate images, commands and event adapters. Managed Agents needs no image.

Option 3. `managed-agents` is the first provider released; `docker-pi` follows. Invariants for both providers:

- Writes to company tools (Linear, GitHub) go only through our credential proxy (HTTP endpoint or MCP server); no API key is placed in any sandbox — Managed Agents vault environment-variable credentials are not used.
- An `operations` row is recorded before every external write.
- Job state, budget and triage stay in our service; the provider only runs the agent.

## Consequences

### Benefits

- The collaborative refinement that saves to the tracker can ship before the container work.

### Trade-offs and Limitations

- With `managed-agents` the executor is Claude (no pi): no multi-model until `docker-pi` ships.
- Conversation history, tool results and sandbox state are stored by Anthropic (not eligible for Zero Data Retention); acceptable for the POC on foo-tag, to be re-checked before the pilot on learnn-com/learnn.
- Beta API: pinned beta header, contract tests on every SDK update.
- ADR-003 now describes the `docker-pi` provider only.

## Adoption Impact

- `adoption/tech/architecture.md`: Execution and sandbox providers.
- `adoption/tech/infrastructure.md`: Execution and Isolation.
- `adoption/tech/tech-stack.md`: Application Libraries (Managed Agents SDK usage).
- `adoption/product/PRD.md`: solution overview, architecture, timeline.
