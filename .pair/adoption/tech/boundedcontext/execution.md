# Execution Context

> Type: **Core**
> Package: `packages/execution`

## Subdomains Covered

- Safe Agent Execution
- Repository Workspace

## Business Scope and Purpose

Owns everything that runs or mediates untrusted work: per-job workspace with the repository clone and its skills, the Docker container, the pi executor, the credential proxy and the model proxy.

Also owns what an environment may contain ([ADR-019](../adr/adr-019-environments.md)): which AI providers and models each agent can use, and the check that no name, variable or setup script looks like a secret. Both are pure functions; `collaboration` receives them injected. `planSandboxStart` applies the same constraints to one start.

The model proxy serves pi one route per run: one of Anthropic, OpenAI and OpenRouter with one model and effort ([ADR-021](../adr/adr-021-sandbox-start-from-environment.md)).

Keeps a thread's sandbox between its runs ([ADR-022](../adr/adr-022-sandbox-outlives-its-run.md)): the docker-pi provider owns the waiting containers, their auto-stop timers and the cap of four; the Managed Agents provider continues a session from its cursor.

## Relationships Between Bounded Context and Sub Domains

- **Safe Agent Execution** — isolation profile, proxies, grants
- **Repository Workspace** — local repository copy, clone at a commit, skills from the clone, tracker resolution

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility | Outcome | Pattern | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| session | contract | low | High | balanced | contract | contract tests expected |
| connectors | contract | low | Low (implementation Medium) | balanced | contract (allowed operations, clients) | contract tests expected |
| integrity | contract | low | Medium | balanced | contract (operations rows before writes) | contract tests expected |

## Integration Patterns

- Only Unix sockets reach the container (credential proxy, model proxy).
- pi runs as `pi --mode rpc` inside the container.
- Anti-corruption: repository and tool content is untrusted and never changes grants.

## Data Ownership

- Persisted through `ExecutionStore` (`packages/shared/src/storage/execution.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- `ThreadSandbox` records: the sandbox of each thread, its state and latest results. `session` writes them through the port.
- workspaces, clone metadata, run capabilities, grants, proxy audit records.

## Team Alignment

- Single developer with coding agents; package `packages/execution`.

## Ubiquitous Language

| Term | Definition |
| ---- | ---------- |
| Workspace | Per-job directory with the repository clone, mounted in the container |
| Grant | Connectors and levels assigned to a run |
| Capability | Local token bound to job, run, generation and expiry |
| Agent | What runs in the sandbox: `pi` (docker-pi) or `managed-agents` |
| Environment | Named, non-secret setup a sandbox starts from: agent, AI provider, model, effort, setup script, variables, auto-stop minutes (pi) |
| Snapshot | The environment as read at one start, with the thread's model and effort; nothing secret |
| Idle sandbox | A pi container or a Managed Agents session that waits for the thread's next run; it holds no valid capability |
| Auto-stop | Minutes an idle pi sandbox waits, from its start snapshot; 0 ends it with its run |
| Invalid environment | One whose provider is off or whose model is no longer allowed: not selectable, never replaced |
| Executor | `pi --mode rpc` process of one run |

## Quality Attributes

- Performance: job start with clone and container p95 <= 60 s.
- Security: fail-closed, no network, no secrets.
- Reliability: executor recreatable, token revoked on stop.

## Encapsulated Knowledge

Isolation profile, proxy rules, token binding, clone strategy.

## Change Vectors

Container runtime, pi version, provider, clone strategy (shallow/mirror).
