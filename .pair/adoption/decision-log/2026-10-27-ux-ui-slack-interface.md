# Decision: Slack-only interface with English commands

## Date

2026-10-27

## Status

Active (revisited 2026-12-23: a web console for settings is added, [ADR-014](../tech/adr/adr-014-web-console-and-identity.md); chat stays the only place for commands and work)

## Category

Convention Adoption

## Context

Bootstrap Phase 2.3, UX/UI section (no assess skill; asked directly). The PRD makes Slack the only interface. The source spec used Italian commands (`esegui`, `stato`, `riprendi`, `correggi`, `chiudi`, `riapri`, `skill`).

## Decision

Slack-only interface; deterministic commands in English (`run`, `skills`, `status`, `stop`, `resume`, `redo`, `close`, `reopen`; admin `unblock`, `budget`, `connectors` from the CLI); bot replies in the user's language with Italian as default; Block Kit with text first, no emoji-only information; configurable bot identity.

## Alternatives Considered

- **Italian commands (source spec)**: rejected by the owner in favour of English.
- **Bilingual commands**: not chosen, one set keeps parsing deterministic.

## Consequences

The PRD was updated to the English command names (`redo` replaces `correggi`).

## Adoption Impact

- `adoption/tech/ux-ui.md`: Interface, Commands, Messages, Accessibility.
- `adoption/product/PRD.md`: command names.
