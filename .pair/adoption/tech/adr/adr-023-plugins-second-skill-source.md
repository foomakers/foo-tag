# ADR-023 — Plugins: a second skill source, pinned by commit

## Status

Accepted in story [#168](https://github.com/foomakers/foo-tag/issues/168) (human approval at PR review, risk:red). Amends [ADR-003](./adr-003-sandbox-isolation.md) (one more read-only mount) and [ADR-021](./adr-021-sandbox-start-from-environment.md) (what travels with a start). Supersedes "skills only from the clone" of [decision-log/2026-11-01-run-repository-skill](../../decision-log/2026-11-01-run-repository-skill.md). ADR-022 is taken by #164.

Amended by [ADR-025](./adr-025-sandbox-outlives-its-run.md) for sandbox reuse across runs.

## Date

2026-12-24

## Context

Skills came only from the repository of the thread. Teams want shared skills, chosen by an org admin, per channel. That is third-party text read by an agent that may hold write Connectors, so its content must change only when an admin says so.

## Options Considered

- **Format**: an own manifest, or the Claude Code marketplace manifest. Chosen: the latter, packages exist already.
- **Pin**: one commit per plugin, or one per marketplace. Chosen: per marketplace, one version to read and to move.
- **pi delivery**: a clone of the marketplace, or the enabled skill directories only. Chosen: the directories, read through the GitHub API. Nothing not enabled enters the container.
- **Managed Agents delivery**: a second mounted repository, or the Skills API. Chosen: the Skills API, versions are immutable and the session names them.
- **Skills API sync**: in the console request, or in the worker. Chosen: the worker, through the queue. It has the Anthropic key and no 25-second limit, and one FIFO group per marketplace serializes it.

## Decision

- **Marketplace**: a GitHub repository readable by the GitHub App in force, with `.claude-plugin/marketplace.json`. No App, no marketplace.
- **Pin**: one 40-hex commit, set when added, moved only by `Aggiorna`. Every read names the commit, never a branch.
- **Plugin**: one manifest entry whose source is a path in the same repository. Any other source is listed as unsupported: the pin would not cover it.
- **Skills taken**: the plugin's `skills/<name>/SKILL.md`, validated as repository skills. Hooks, commands, agents, MCP servers and `plugin.json` are not read.
- **Enablement**: per plugin, off, all channels, or chosen channels. New plugins are off. No delete. A plugin dropped by an update goes off in the same write as the pin.
- **Collisions**: a repository skill wins, even one excluded as invalid. Two plugins with the same skill name are both excluded for it. `skills` names both cases.
- **Start**: the set is resolved once per start and travels with it. Managed Agents keeps it for the session, pi reads it again at the next run.
- **Managed Agents**: one custom skill per plugin skill, one version per pin. The session lists explicit versions, never `latest`. A refused or not yet synced skill is left out and named in the thread.
- **pi**: the runner host reads the files at the pin into a directory outside the clone, mounted read-only at `/plugins`, removed with the job. An unreachable pin leaves that marketplace out and the thread is told.
- **`run` of a skill left out** does not start.

## References checked

Read on 2026-12-24, before any code.

| Fact | Source |
| --- | --- |
| `name`, `owner` and `plugins` are required; an entry needs `name` and `source` | [marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference) |
| A path source starts with `./`, or is a bare name under `metadata.pluginRoot`; `..` fails | same |
| Names: letters, digits, `.`, `_`, `-`, starting with a letter or digit, no `..` | same |
| An entry at the marketplace root that lists `skills` loads only those directories | [plugins reference](https://code.claude.com/docs/en/plugins-reference) |
| `POST /v1/skills` and `POST /v1/skills/{id}/versions`, multipart `files[]` under one top directory with `SKILL.md` at its root | [create skill](https://platform.claude.com/docs/en/api/skills/create-skill), [create version](https://platform.claude.com/docs/en/api/skills/create-skill-version) |
| No beta header. Responses carry `latest_version_id` and the version's `id` (`skver_…`) | [skills guide](https://platform.claude.com/docs/en/build-with-claude/skills-guide) |
| The skill's `name` is fixed by its first upload | create version |
| Skill `name`: 64 characters, lowercase, digits, hyphens, no `anthropic` or `claude`; `description`: 1,024 characters | [skills overview](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview) |
| 500 skills per session; `agent_with_overrides.skills` replaces the agent's list in full | [skills](https://platform.claude.com/docs/en/managed-agents/skills), [sessions](https://platform.claude.com/docs/en/managed-agents/sessions) |

Not stated there: an upload size limit, and whether `anthropic-version` changes the Skills API responses. The client sends the version of their examples, `2026-10-21`.

## Consequences

- An enabled plugin replaces the skills configured on the Managed Agents agent itself for that session.
- After `Aggiorna`, Managed Agents sessions miss the plugin skills until the worker has synced them.
- The Skills API refuses skills the repository rules accept, such as an uppercase name. pi still runs them.
- A skill that uses files outside its own directory does not find them.
- A crash between an upload and its save leaves an unused skill or version at Anthropic.
- One marketplace holds at most 90 plugins and 200 skills: its item and the pin write stay within the store's limits.
- Rollback: switch every plugin off ⇒ repository skills only.
- Real GitHub and Anthropic are unverified: fakes at both seams.

## Adoption Impact

- [Sandbox providers](../architecture.md#sandbox-providers)
- [Execution](../boundedcontext/execution.md) context, [repository workspace](../../product/subdomain/repository-workspace.md) subdomain
- [Console pages](../ux-ui.md)
