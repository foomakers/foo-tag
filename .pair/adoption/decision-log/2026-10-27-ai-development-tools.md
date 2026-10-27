# Decision: AI development tools

## Date

2026-10-27

## Status

Active

## Category

Tooling Preference

## Context

The project is built by one developer with coding agents. Project state: `claude` and `codex` installed, pi in the repository, pair skills and workflows installed for these three harnesses (`pair.config.json`). The product itself runs pi as executor.

## Decision

pi, Claude Code and Codex adopted as AI development assistants with a Level 3 maturity target (agent workflows and skills), human review of all AI-generated code. No MCP in development: GitHub through the `gh` CLI. Strategic work uses Claude Opus through the pair skills.

## Alternatives Considered

- **GitHub MCP server**: richer assistant integration, but extra configuration in three harnesses; not needed for the POC.
- **Level 1-2 (Type A default)**: below the project's actual state (skills, agent workflows).
- **Cursor / Windsurf**: excluded for now.

## Consequences

Using pi daily in development builds knowledge needed for gate A. Pair updates must keep the harness configuration (verified with `pair-cli update`).

## Adoption Impact

- `adoption/tech/tech-stack.md`: AI Development section.
