# Decision: Allowed repositories per channel, one per thread; tracker resolved per repository

## Date

2026-12-24

## Status

Active

## Category

Convention Adoption

## Context

[#161](https://github.com/foomakers/foo-tag/issues/161) lets a member name the repository a thread works on, or confirm the one the bot proposes. PRD Must-Have 1 bound a channel to one repository; initiative #145 turns it into a list. With two repositories in a channel, a tracker answer remembered per channel would send one repository's backlog to the other's tracker.

## Decision

- **List.** Per channel: allowed repositories (`owner/name`) and an optional default among them, stored with the [channel defaults](../tech/boundedcontext/collaboration.md) and read on every request. A channel admin or an org admin saves them; everyone signed in reads. A binding's legacy `repo` reads as a list of one that is also the default, until a list is saved. An empty list is a chat-only channel. A channel [linked from the console](./2026-12-24-link-channels-from-console.md) starts empty and gets its list the same way.
- **One per thread.** In this order: the locked one, the one named in the message, the thread's choice (Tune's `nessuno` included), the channel default. A name is `owner/name`, or a bare name only one allowed repository has. Only a message addressed to the bot names one. The default is used without confirmation and announced when work starts.
- **Unclear name.** Refused outright: a GitHub link, `repo x/y`, the owner of an allowed repository, or a message that only chooses. Any other unknown `x/y`, whatever precedes it, may be a branch or a module: before the sandbox exists nothing starts and the bot asks whether to use the allowed repository. Code paths (`src/x`, `x/y.ts`, `x/y/z.go`) and slashed words (`and/or`, `CI/CD`) are not names. The allowed `owner/name` in the text settles it. Once the sandbox exists it is ordinary text.
- **Proposal.** With none of these, the coordinator may call one tool that proposes a repository. Code drops anything outside the list. The requester or a channel admin confirms, by user id, and every check runs again on the answer. No proposal: the bot asks which.
- **Use it.** Runs the held request, for a proposal and for an unclear name. The question carries its message id: the text is read again from the store, so any process can run it, once, as its author. If the author deleted it, the bot sets the repository and asks to send the request again.
- **App check.** On save (added repositories), on selection and at use. Missing: refused with the installation link. Check unavailable: refused, nothing set. Without a GitHub App (legacy tokens) GitHub answers at use.
- **Lock.** Once the sandbox exists the thread keeps its repository. Removed from the channel, a repository is lost by threads without a sandbox; a running sandbox keeps its clone and can be stopped, but no new run starts on it.
- **Tracker per repository.** Reads and writes: the repository's declaration, then the operator's `tracker` for the binding whose `repo` it is, then the answer remembered for that repository, then a question that holds the operation. An answer is never used for another repository. Reads of a binding's own `repo` that declares nothing use GitHub, as the configuration documents. A declaration that cannot be read, such as a failed checkout, skips both the operator's `tracker` and GitHub.
- **Runtime per repository.** Skills, checkout, sandbox mount and publication are resolved for the thread's repository, lazily; a repository no channel allows is never mounted.

## Alternatives Considered

- **`repo <name>` command.** One more thing to learn; people already write the name.
- **Confirm the default too.** A click in every thread for a choice an admin already made.
- **Let the model choose.** A hostile message could steer it; [the hostile-content review](./2026-12-14-hostile-content-grant-review.md) keeps such choices in code and with people.
- **Tracker per channel.** Wrong as soon as two repositories differ.
- **Pick from the App's installation list.** Needs a wider GitHub grant for the console.

## Consequences

- Existing channels keep working without a migration. Their threads now start with a note naming the default repository.
- Tracker answers remembered per channel before this change are not reused: the bot asks once per repository.
- A pasted GitHub link to a repository outside the list counts as naming it, and is refused.
- An ordinary `x/y` such as `pass/fail` can raise the question: one click is better than work on the wrong repository.
- The backlog read held by a tracker question lives in the process that asked. When another one receives the answer, the bot saves it and asks to send the request again.
- The console API reads the GitHub App key, already in its SSM parameter, to check a repository. No token or clone URL reaches a message, a log or the page.
- A single host has no console: its channels keep the `repo` of their entry.

## Adoption Impact

PRD, `ux-ui.md`, `boundedcontext/collaboration.md`, `boundedcontext/session.md`, onboarding runbook, Telegram guide and website guides updated.
