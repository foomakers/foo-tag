# Architecture

## Purpose

This document contains the **validated architectural decisions** for the project. It serves as the authoritative reference for all architectural patterns, system boundaries, and design principles that have been proposed by AI and validated by the development team during the **Strategic Preparation** phase outlined in the [way-of-working.md](../../knowledge/way-of-working.md).

**Who modifies this:** Development team with AI assistance (🤖🤝👨‍💻) during Strategic Preparation  
**When:** During PRD creation, bounded context definition, and architectural decision processes  
**Authority:** All architectural implementations must follow these adopted standards

## Core Pattern

**Modular monolith** ([ADR-001](./adr/adr-001-architecture-pattern.md)): one service, one deployable, one SQLite database. Business logic lives in workspace packages shared by every frontend.

## Frontends (`apps/`)

- `service` — Slack frontend and composition root (process lifecycle, wiring).
- `admin-cli` — operator frontend.

New frontends reuse the same packages; no business logic lives in an app.

## Module Rules (`packages/`)

- **One package per bounded context.** Distinctions inside a context are folders, not packages, until a concrete forcing function (independent versioning/publishing, a distinct consumer) justifies a split.
- Each package exposes a public API from its entry point; importing another package's internals is forbidden.
- Dependencies point from apps to packages, never the reverse; no cycles between packages.
- No mandatory ports-and-adapters layer: external SDKs are wrapped only where a test needs a fake (Slack, pi, model provider, connectors) or where the PRD requires a boundary (credential proxy, model proxy).
- The package list follows the bounded-context catalog in [boundedcontext/](./boundedcontext/README.md).

## Packages (bounded contexts)

| Package | Context | Type |
| ------- | ------- | ---- |
| `packages/collaboration` | Collaboration | Core |
| `packages/session` | Session | Core |
| `packages/execution` | Execution | Core |
| `packages/integrity` | Integrity | Supporting |
| `packages/slack` | Slack | Infrastructure |
| `packages/connectors` | Connectors | Infrastructure |
| `packages/shared` | Shared kernel (config, logging, SQLite connection) | — |

See [boundedcontext/](./boundedcontext/README.md). The scaffold packages created before this decision (`hub`, `runner`, `db`, `credential-proxy`, `model-proxy`, `skills-catalog`) are to be reshaped into this list.
