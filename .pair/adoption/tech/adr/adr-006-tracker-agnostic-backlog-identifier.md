# ADR-006 — Tracker-agnostic backlog port and issue identifier

## Status

Accepted

## Date

2026-12-14

## Context

`BacklogIssue` carried only a numeric `number`, rendered as `#<n>`. Linear identifiers are strings (`ENG-123`). The backlog port was named after GitHub.

## Options Considered

Replace `number` with a string identifier. Or add a string `identifier` next to `number`.

## Decision

Rename the port to `BacklogApi` (`GitHubBacklogApi` stays as an alias). Add a required string `identifier` to `BacklogIssue`: GitHub maps `String(number)`, Linear maps its native `TEAM-123`. `getIssue` accepts `number | string`. Replies render `#<identifier>` for numeric identifiers and the native identifier otherwise. `number` stays for existing consumers.

## Consequences

Every `BacklogIssue` producer must set `identifier`. GitHub behaviour is unchanged.

## Adoption Impact

Architecture: connectors expose one tracker-agnostic read port; trackers map into it (anti-corruption).
