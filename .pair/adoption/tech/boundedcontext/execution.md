# Execution Context

> Type: **Core**
> Package: `packages/execution`

## Subdomains Covered

- Safe Agent Execution
- Repository Workspace

## Business Scope and Purpose

Owns everything that runs or mediates untrusted work: per-sandbox workspace with the repository clone and its skills, the Docker container, the pi and Claude Code executors, the credential proxy, the model proxy and the egress proxy.

The [agent catalogue](../adr/adr-024-agents-plugin-model.md) fixes each Docker image source, version, executable, event format and provider choices. An org admin can install a release of Claude Code. A conditional write claims one build attempt. A failed build records the failed step for retry. The service checks the installed image against the release pin when it offers a choice, plans a start and launches a job. Turning Claude Code off invalidates dependent environments and leaves running jobs alone.

Also owns what an environment may contain ([ADR-019](../adr/adr-019-environments.md)): which AI providers and models each agent can use, and the check that no name, variable or setup script looks like a secret. Both are pure functions; `collaboration` receives them injected. `planSandboxStart` applies the same constraints to one start.

Execution owns the shared-use list ([ADR-028](../adr/adr-028-environment-subscriptions.md)). Only OpenCode Go on pi qualifies. The route stays disabled outside offline fixtures. A lease requires a matching environment and active subscription with a listed model. Thread model overrides are refused. The host adds the key and session ID, meters tokens at zero spend and fails on provider refusal without fallback. Turning the subscription off blocks new leases.

Also reads marketplaces and gives a channel its skills ([ADR-023](../adr/adr-023-plugins-second-skill-source.md)): the repository's, then those of its plugins. Who may pin or switch on a plugin is `collaboration`'s role check, applied by the console API.

Brings the channel's Connectors to the sandbox ([ADR-022](../adr/adr-022-connectors-in-sandboxes.md)): `sandboxConnectors` binds the gateway to the thread and member of a run. Managed Agents custom tools are answered by the provider, pi reaches a per-container JSON-RPC socket with a per-run capability. The channel configuration is the only grant. Claude Code receives no Connector grant.

For Claude Code the model proxy allows one approved Anthropic model with the org API key and checks the agent’s tool names and betas. It rejects subscriptions. The model proxy serves pi one route per run: one of Anthropic, OpenAI and OpenRouter with one model and effort ([ADR-021](../adr/adr-021-sandbox-start-from-environment.md)).

Applies the network rules of an environment ([ADR-026](../adr/adr-026-sandbox-network-rules.md)): `decideEgress` is the pure policy, `egress-proxy` enforces it for pi and records refusals, `cloudEnvironmentFor` provisions the Managed Agents environment.

Keeps a thread's sandbox between its runs ([ADR-025](../adr/adr-025-sandbox-outlives-its-run.md)): the docker-pi provider owns the waiting containers, their auto-stop timers and the cap of four; the Managed Agents provider continues a session from its cursor.

Captures the base-relative binary diff at teardown. Docker uses a private Git directory with trusted base objects. Managed Agents uses a fixed turn and a session-scoped file with a verified digest. On restore, checks the stored binding, expiry and content hash before applying to a fresh sandbox on the recorded commit. A failed save retains the Docker workspace. See [ADR-027](../adr/adr-027-named-sandbox-patches.md).

## Relationships Between Bounded Context and Sub Domains

- **Safe Agent Execution** — isolation profile, proxies, grants
- **Repository Workspace** — local repository copy, clone at a commit, skills from the clone and from pinned plugins, tracker resolution

### Cross-Context Relationship Assessment

One team and one process: socio-technical distance is low everywhere, and every relationship goes through the other package's public API (`contract`). Each context owns its own SQLite tables; no context reads another's tables.

| Related Context | Integration Strength | Socio-Technical Distance | Volatility                  | Outcome  | Pattern                                                          | Notes                   |
| --------------- | -------------------- | ------------------------ | --------------------------- | -------- | ---------------------------------------------------------------- | ----------------------- |
| session         | contract             | low                      | High                        | balanced | contract                                                         | contract tests expected |
| connectors      | contract             | low                      | Low (implementation Medium) | balanced | contract (allowed operations, clients, `ConnectorGateway` calls) | contract tests expected |
| integrity       | contract             | low                      | Medium                      | balanced | contract (operations rows before writes)                         | contract tests expected |

## Integration Patterns

- Only Unix sockets reach the container (credential proxy, model proxy, and the egress proxy for pi under network rules).
- pi uses `pi --mode rpc`. Claude Code uses headless stream JSON with project settings, session persistence and hooks disabled. Both use the same isolation profile.
- Anti-corruption: repository and tool content is untrusted and never changes grants.

## Data Ownership

- Persisted through `ExecutionStore` (`packages/shared/src/storage/execution.ts`); SQLite adapter in `packages/storage-sqlite`, injected by the apps ([ADR-009](../adr/adr-009-storage-ports.md)).
- `ThreadSandbox` records: the sandbox of each thread, its state and latest results. `session` writes them through the port.
- Workspaces, clone metadata, run capabilities, grants, proxy audit records and egress denials.
- `ConfigStore` holds agent state, the pinned image and default flag, plus an attempt ID while installing or a short reason on failure. The SQLite and DynamoDB adapters compare the expected record on each write.

## Team Alignment

- Single developer with coding agents; package `packages/execution`.

## Ubiquitous Language

| Term                | Definition                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Workspace           | Per-sandbox directory with the repository clone, mounted in the container                                                           |
| Grant               | Connectors and levels a skill declares. Sandbox Connector tools ignore it: the channel's operation list decides                 |
| Requester           | Team, channel, thread and member a run serves; without it a run has no Connector tools                                          |
| Capability          | Local token bound to job, run, generation and expiry; one per job for the model socket, one for the Connector socket            |
| Agent               | `pi` or `claude-code` on Docker, or the hosted `managed-agents` service                                                                  |
| Environment         | Named, non-secret setup a sandbox starts from: agent, AI provider, model, effort, setup script, variables                       |
| Network rules       | What a sandbox may reach: none, listed domains or any public destination; absent = the behaviour before them                    |
| Egress denial       | A pi call the rules refused: run, host, port, reason                                                                            |
| Snapshot            | The environment as read at one start, with the thread's model and effort; nothing secret                                        |
| Idle sandbox        | A pi container or a Managed Agents session that waits for the thread's next run; it holds no valid capability                     |
| Auto-stop           | Minutes an idle pi sandbox waits, from its start snapshot; 0 ends it with its run                                                 |
| Invalid environment | An environment with an unavailable agent, provider or model. It is excluded from selection without fallback                                   |
| Marketplace         | GitHub repository, readable by the GitHub App, with a `.claude-plugin/marketplace.json` manifest                                |
| Plugin              | One manifest entry inside the marketplace repository; only its `skills/` are used. Off, on for all channels, or for chosen ones |
| Pin                 | The one commit a marketplace is read at; only an org admin moves it                                                             |
| Executor            | The pi or Claude Code process for one run                                                                                              |

## Quality Attributes

- Performance: job start with clone and container p95 <= 60 s.
- The sandbox has no secrets. Its network rules fail closed. Plugin content changes only with a pin.
- Reliability: executor recreatable, token revoked on stop.

## Encapsulated Knowledge

Isolation profile, proxy rules, token binding, clone strategy.

## Change Vectors

Container runtime, agent versions, provider, clone strategy (shallow/mirror).
