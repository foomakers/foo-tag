# Decision: Optional repository bindings for configured channels

## Date

2026-12-23

## Status

Active. Revisited by [links from the console](./2026-12-24-link-channels-from-console.md): the stored bindings decide where the bot responds, and removing an entry no longer disables chat.

## Category

Convention Adoption

## Context

[#149](https://github.com/foomakers/foo-tag/issues/149) delivers the chat-only channel scope of initiative #145. Teams need general Slack and Telegram conversations without a repository or a sandbox.

## Decision

An entry in `FOO_TAG_CHANNELS` can omit `repo`. The configured channel list and access grants still control where the bot responds. Chat-only threads use the coordinator and existing budgets. They have no sandbox, skills, repository grounding or memory proposals. For a backlog question, ask which repository to use and wait until an authorized binding is available. If there is none, explain how to configure one. The repository’s tracker rules apply once the binding is available. Thread-level selection: [allowed repositories per channel](./2026-12-24-channel-repositories.md) (#161).

## Alternatives Considered

- **Require a binding for all channels.** This prevents chat-only use.
- **Infer a repository from the question.** A repository name in a message does not grant access. Thread-level repository selection needs its own authorization.

## Consequences

Existing bindings and the legacy single-channel variables keep their behavior. The SQLite and DynamoDB configuration documents can both store an absent `repo`. Removing a channel entry disables chat there.

## Adoption Impact

[PRD](../product/PRD.md) describes optional bindings, chat-only routing and the repository question for backlog work.
